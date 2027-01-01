import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';

// Story 66.2 golden tests for the on-disk copy. Same idiom as claudeTranscriptCache.test.ts —
// real files, tiny chunks and fingerprints, the full parse as the reference for records AND the
// reload pipeline's view — plus a copy threshold of 0 and "a new cache instance = a restart":
// the singleton the buffer manager reads through is a proxy whose instance a test replaces.
const h = vi.hoisted(() => ({
  root: '',
  file: '',
  restart: (() => {}) as () => void,
  instance: (() => null) as () => unknown,
  logs: { info: [] as string[], warn: [] as string[] },
}));

vi.mock('../sessionService.js', () => ({
  sessionService: {
    getSessionProvider: vi.fn(async () => 'claude'),
    getSessionFilePath: vi.fn(() => h.file),
    getProjectDir: vi.fn((slug: string) => `/mock/projects/${slug}`),
  },
}));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: (m: string) => h.logs.info.push(m),
    warn: (m: string) => h.logs.warn.push(m),
    error: vi.fn(),
    verbose: vi.fn(),
  }),
}));
vi.mock('sharp', () => ({ default: vi.fn() }));
vi.mock('../claudeTranscriptCache.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../claudeTranscriptCache.js')>();
  const make = () => new mod.ClaudeTranscriptCache({ readChunkBytes: 7, fingerprintBytes: 16, copyThresholdBytes: 0, recordsRoot: () => h.root });
  const holder = { current: make() };
  h.restart = () => {
    holder.current = make();
  };
  h.instance = () => holder.current;
  const proxy = new Proxy({} as InstanceType<typeof mod.ClaudeTranscriptCache>, {
    get: (_target, prop) => {
      const value = Reflect.get(holder.current, prop);
      return typeof value === 'function' ? value.bind(holder.current) : value;
    },
    set: (_target, prop, value) => Reflect.set(holder.current, prop, value),
  });
  return { ...mod, claudeTranscriptCache: proxy };
});

import { ClaudeTranscriptCache, claudeTranscriptCache, type TranscriptReadStats } from '../claudeTranscriptCache.js';
import { parseJSONLFile } from '../historyParser.js';
import { SessionBufferManager } from '../sessionBufferManager.js';
import { relocationGate } from '../projectRelocationGate.js';

const SID = 'session-1';
const SLUG = 'proj';

let tsCounter = 0;
const ts = () => new Date(Date.UTC(2026, 9, 1, 0, 0, tsCounter++)).toISOString();
const user = (uuid: string, parent: string | null, text = `u-${uuid}`) =>
  JSON.stringify({ uuid, parentUuid: parent, type: 'user', timestamp: ts(), message: { role: 'user', content: text } });
const asst = (uuid: string, parent: string | null, text = `a-${uuid}`) =>
  JSON.stringify({
    uuid, parentUuid: parent, type: 'assistant', timestamp: ts(),
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  });
const queueOp = () => JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: ts(), content: 'queued' });
const lines = (...ls: string[]) => ls.map((l) => `${l}\n`).join('');
const exists = (p: string) => fs.stat(p).then(() => true, () => false);
const current = () => h.instance() as ClaudeTranscriptCache;

describe('ClaudeTranscriptCache — on-disk copy (Story 66.2)', () => {
  const mgr = new SessionBufferManager();
  let copyDir: string;
  let copyRecords: string;
  let copyMeta: string;

  const write = (content: string | Buffer) => fs.writeFile(h.file, content);
  const append = (content: string | Buffer) => fs.appendFile(h.file, content);
  const readMeta = async () => JSON.parse(await fs.readFile(copyMeta, 'utf-8')) as Record<string, unknown>;
  const writeMeta = async (patch: Record<string, unknown>) => fs.writeFile(copyMeta, JSON.stringify({ ...(await readMeta()), ...patch }));
  /** A restart: the writes queued so far land, then a cache with an empty memory. */
  const restart = async () => {
    await claudeTranscriptCache.settlePersists();
    h.restart();
  };

  /** Full parse (bypass) vs the cache path, as raw records and through the reload pipeline. */
  async function expectEquivalent(branchSelections?: Record<string, number>): Promise<TranscriptReadStats> {
    claudeTranscriptCache.bypass = true;
    const refRecords = await claudeTranscriptCache.getRecords(h.file);
    const refView = await mgr.reloadFromJSONL(SID, SLUG, branchSelections);
    claudeTranscriptCache.bypass = false;

    const stats: TranscriptReadStats = { outcome: 'hit', bytesRead: 0 };
    const records = await claudeTranscriptCache.getRecords(h.file, stats);
    expect(records).toEqual(refRecords);
    expect(records).toEqual(await parseJSONLFile(h.file));
    const view = await mgr.reloadFromJSONL(SID, SLUG, branchSelections);
    expect(view).toEqual(refView);
    await claudeTranscriptCache.settlePersists();
    return stats;
  }

  /** The copy on disk, read by a fresh instance, equals the full parse and is taken as is. */
  async function expectCopyServes(): Promise<TranscriptReadStats> {
    await restart();
    const stats = await expectEquivalent();
    expect(stats.outcome).toBe('copy');
    return stats;
  }

  beforeEach(async () => {
    tsCounter = 0;
    h.logs.info.length = 0;
    h.logs.warn.length = 0;
    h.root = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-tcopy-'));
    await fs.mkdir(path.join(h.root, SLUG), { recursive: true });
    h.file = path.join(h.root, SLUG, `${SID}.jsonl`);
    copyDir = path.join(h.root, SLUG, 'history-cache');
    copyRecords = path.join(copyDir, `${SID}.claude-records`);
    copyMeta = path.join(copyDir, `${SID}.claude-meta`);
    h.restart();
  });

  afterEach(async () => {
    await claudeTranscriptCache.settlePersists();
    await fs.rm(h.root, { recursive: true, force: true });
  });

  it('#1 a new instance reads the copy and only the fingerprints from the transcript', async () => {
    await write(lines(user('u1', null), asst('a1', 'u1'), user('u2', 'a1')));
    expect((await expectEquivalent()).outcome).toBe('build');
    expect(await exists(copyRecords)).toBe(true);
    expect(await exists(copyMeta)).toBe(true);
    const meta = await readMeta();
    expect(meta).toMatchObject({ version: 1, byteOffset: (await fs.stat(h.file)).size, recordCount: 3 });

    const stats = await expectCopyServes();
    expect(stats.bytesRead).toBe(32); // head + tail fingerprints; no appended byte
    expect(stats.copyBytesRead).toBe((await fs.stat(copyRecords)).size);
    expect(h.logs.info.filter((m) => m.includes('refused'))).toEqual([]);
  });

  it('#2 appends after the copy: only the appended bytes, and the copy is appended to', async () => {
    await write(lines(user('u1', null), asst('a1', 'u1')));
    await expectEquivalent();
    const text = '한글 가나다 🎉 emoji 測試';
    for (let turn = 2; turn <= 4; turn++) {
      const before = await fs.readFile(copyRecords);
      const added = Buffer.from(lines(user(`u${turn}`, `a${turn - 1}`, text), asst(`a${turn}`, `u${turn}`, `${text} ✓`)));
      // A multibyte character split across two appends.
      const cut = added.indexOf(Buffer.from('🎉')) + 2;
      await append(added.subarray(0, cut));
      await restart();
      expect((await expectEquivalent()).outcome).toBe('copy');
      await append(added.subarray(cut));
      await restart();
      const stats = await expectEquivalent();
      expect(stats.outcome).toBe('copy');
      expect(stats.bytesRead).toBeGreaterThanOrEqual(added.length - cut);
      expect(stats.bytesRead).toBeLessThanOrEqual(added.length + 32);
      const after = await fs.readFile(copyRecords);
      expect(after.length).toBeGreaterThan(before.length);
      expect(after.subarray(0, before.length).equals(before)).toBe(true); // appended, not rewritten
      expect((await readMeta()).byteOffset).toBe((await fs.stat(h.file)).size);
    }
    // In the same process too: the memory entry's appended records reach the copy.
    await append(lines(user('u5', 'a4')));
    expect((await expectEquivalent()).outcome).toBe('hit');
    expect((await readMeta()).recordCount).toBe(9);
    await expectCopyServes();
  });

  it('#3 an unterminated last line and a pending trailing trim carry across the copy', async () => {
    const last = asst('a2', 'u2');
    await write(lines(user('u1', null), asst('a1', 'u1'), user('u2', 'a1')) + last.slice(0, 20));
    await expectEquivalent();
    await expectCopyServes();
    await append(last.slice(20));
    await expectCopyServes(); // complete JSON, still no newline
    await append(`\n${user('u3', 'a2')}\n`);
    await expectCopyServes();

    // NBSP is JS whitespace but not JSON whitespace: the record stands only while it is last.
    await write(`${user('t1', null)}\u00A0\n`);
    await restart();
    await expectEquivalent();
    expect((await readMeta()).trimTail).not.toBeNull();
    await expectCopyServes();
    await append('  \n');
    await expectCopyServes();
    await append(lines(user('t2', null)));
    await expectCopyServes();
  });

  it('#4 uuid-less lines before and after the copy keep the full parse line numbers', async () => {
    await write(lines(queueOp(), user('u1', null), '{not json', '   '));
    await expectEquivalent();
    await append(lines('\r', queueOp(), asst('a1', 'u1'), '', queueOp()));
    await restart();
    expect((await expectEquivalent()).outcome).toBe('copy');
    const synthetic = (await claudeTranscriptCache.getRecords(h.file)).filter((r) => r.uuid.startsWith('__line-')).map((r) => r.uuid);
    expect(synthetic).toEqual((await parseJSONLFile(h.file)).filter((r) => r.uuid.startsWith('__line-')).map((r) => r.uuid));
    await expectCopyServes();
  });

  describe('#5 a transcript that no longer matches its copy is parsed whole and the copy remade', () => {
    const rewrites: Array<[string, () => Promise<void>, () => Promise<void>]> = [
      ['shrank', () => write(lines(user('u1', null), asst('a1', 'u1', 'AAAA'), user('u2', 'a1'))), () => write(lines(user('u1', null)))],
      [
        'same-size overwrite',
        () => write(lines(user('u1', null), asst('a1', 'u1', 'AAAA'))),
        async () => write((await fs.readFile(h.file, 'utf-8')).replace('AAAA', 'BBBB')),
      ],
      [
        'larger overwrite',
        () => write(lines(user('u1', null), asst('a1', 'u1', 'first'))),
        () => write(lines(user('u1', null), asst('a1', 'u1', 'rewritten-longer'), user('u2', 'a1'))),
      ],
      [
        'head changed',
        () => write(lines(JSON.stringify({ tag: 'XXXX', uuid: 'u1', parentUuid: null, type: 'user', timestamp: '2026-10-01T00:00:00.000Z', message: { role: 'user', content: 'x' } }), asst('a1', 'u1'))),
        async () => write((await fs.readFile(h.file, 'utf-8')).replace('XXXX', 'YYYY')),
      ],
      [
        'not grown, yet written since',
        () => write(lines(user('u1', null), asst('a1', 'u1'))),
        async () => {
          const later = new Date(Date.now() + 60_000);
          await fs.utimes(h.file, later, later);
        },
      ],
    ];

    it.each(rewrites)('%s', async (_label, first, then) => {
      await first();
      await expectEquivalent();
      await then();
      await restart();
      expect((await expectEquivalent()).outcome).toBe('rebuild');
      expect(h.logs.info.some((m) => m.includes('transcript copy refused'))).toBe(true);
      // Remade from the transcript as it is now.
      expect((await readMeta()).byteOffset).toBe((await fs.stat(h.file)).size);
      await expectCopyServes();
    });
  });

  it('#6 a deleted transcript answers [] (missing) and takes its copy along', async () => {
    await write(lines(user('u1', null)));
    await expectEquivalent();
    await restart();
    await fs.rm(h.file);
    const stats: TranscriptReadStats = { outcome: 'hit', bytesRead: 0 };
    expect(await claudeTranscriptCache.getRecords(h.file, stats)).toEqual([]);
    expect(stats.outcome).toBe('missing');
    expect(await exists(copyRecords)).toBe(false);
    expect(await exists(copyMeta)).toBe(false);
  });

  it('#6 a stat failure other than a missing file leaves the copy', async () => {
    await write(lines(user('u1', null)));
    await expectEquivalent();
    await restart();
    const spy = vi.spyOn(fsp, 'stat').mockRejectedValueOnce(Object.assign(new Error('EPERM: injected'), { code: 'EPERM' }));
    const stats: TranscriptReadStats = { outcome: 'hit', bytesRead: 0 };
    expect(await claudeTranscriptCache.getRecords(h.file, stats)).toEqual(await parseJSONLFile(h.file));
    expect(stats.outcome).toBe('missing');
    spy.mockRestore();
    expect(await exists(copyMeta)).toBe(true);
    await expectCopyServes();
  });

  describe('#7 the copy files themselves', () => {
    beforeEach(async () => {
      await write(lines(user('u1', null), asst('a1', 'u1'), user('u2', 'a1')));
      await expectEquivalent();
    });

    it('longer than its meta (an append whose meta never landed): read up to the meta, cut before the next append', async () => {
      await fs.appendFile(copyRecords, `${JSON.stringify({ uuid: 'ghost', type: 'user' })}\n`);
      await append(lines(asst('a2', 'u2')));
      await restart();
      expect((await expectEquivalent()).outcome).toBe('copy');
      expect(await fs.readFile(copyRecords, 'utf-8')).not.toContain('ghost');
      expect((await readMeta()).copyBytes).toBe((await fs.stat(copyRecords)).size);
      await expectCopyServes();
    });

    const faults: Array<[string, () => Promise<void>, TranscriptReadStats['outcome']]> = [
      ['shorter than its meta', async () => fs.truncate(copyRecords, (await fs.stat(copyRecords)).size - 3), 'rebuild'],
      ['meta missing', () => fs.rm(copyMeta), 'build'],
      ['meta unreadable', () => fs.writeFile(copyMeta, '{"version":1,'), 'rebuild'],
      ['meta of another shape', () => writeMeta({ recordCount: 'three' }), 'rebuild'],
      [
        'a record line that does not parse',
        async () => {
          const body = await fs.readFile(copyRecords);
          body[1] = 0x78; // `{x` where `{"` was — same length, no longer JSON
          await fs.writeFile(copyRecords, body);
        },
        'rebuild',
      ],
      ['another record count', async () => writeMeta({ recordCount: 4 }), 'rebuild'],
      ['another cache version', async () => writeMeta({ version: 999 }), 'rebuild'],
    ];

    it.each(faults)('%s: parsed whole, no error, copy remade', async (_label, fault, outcome) => {
      await fault();
      await restart();
      expect((await expectEquivalent()).outcome).toBe(outcome);
      await expectCopyServes();
    });
  });

  it('#8 tree cases through the copy: compact boundary and edit-resend branches', async () => {
    await write(lines(user('r1', null), asst('ra1', 'r1'), user('cmd', 'ra1', '<command-name>/compact</command-name>')));
    await expectEquivalent();
    await append(lines(
      JSON.stringify({ uuid: 'cb', parentUuid: null, type: 'system', subtype: 'compact_boundary', timestamp: ts(), content: 'Conversation compacted' }),
      user('summary', 'cb', 'This session is being continued from a previous conversation'),
      user('p1', 'cmd', 'after compact'),
      asst('pa1', 'p1'),
    ));
    await expectCopyServes();
    await append(lines(user('p2', 'pa1', 'original'), asst('pa2', 'p2'), user('p2b', 'pa1', 'edited'), asst('pa2b', 'p2b')));
    await expectCopyServes();
    await restart();
    for (const selections of [{ pa1: 0 }, { pa1: 1 }]) {
      const stats = await expectEquivalent(selections);
      expect(['copy', 'hit']).toContain(stats.outcome);
    }
  });

  describe('#9 invalidation races', () => {
    it('an invalidation during a copy write in flight: the old copy never comes back', async () => {
      await write(lines(user('u1', null), asst('a1', 'u1')));
      const instance = current() as unknown as { writeRecords: (...args: unknown[]) => Promise<number | null> };
      const original = instance.writeRecords.bind(instance);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const inWrite = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const spy = vi.spyOn(instance, 'writeRecords').mockImplementationOnce(async (...args: unknown[]) => {
        entered();
        await gate;
        return original(...args);
      });
      await claudeTranscriptCache.getRecords(h.file);
      await inWrite;
      const invalidated = claudeTranscriptCache.invalidate(h.file);
      release();
      await invalidated;
      spy.mockRestore();
      expect(await exists(copyMeta)).toBe(false);
      expect(await exists(copyRecords)).toBe(false);
      await restart();
      expect((await expectEquivalent()).outcome).toBe('build');
    });

    it('an invalidation queued behind a read that would load the copy: that read parses, the copy goes', async () => {
      await write(lines(user('u1', null), asst('a1', 'u1')));
      await expectEquivalent();
      await restart();
      const stats: TranscriptReadStats = { outcome: 'hit', bytesRead: 0 };
      const pending = claudeTranscriptCache.getRecords(h.file, stats);
      const invalidated = claudeTranscriptCache.invalidate(h.file);
      expect(await pending).toEqual(await parseJSONLFile(h.file));
      expect(stats.outcome).toBe('build');
      await invalidated;
      expect(await exists(copyMeta)).toBe(false);
      expect((await expectEquivalent()).outcome).toBe('build');
    });

    it('an append right after an invalidation is read from the transcript', async () => {
      await write(lines(user('u1', null)));
      await expectEquivalent();
      await write(lines(user('u1', null), asst('a1', 'u1', 'rewritten')));
      void claudeTranscriptCache.invalidate(h.file);
      expect((await expectEquivalent()).outcome).toBe('build');
      await expectCopyServes();
    });
  });

  it('#10 invalidateDirectory removes only Claude copies — one project folder, or all of them', async () => {
    const otherSlug = path.join(h.root, 'other');
    await fs.mkdir(otherSlug, { recursive: true });
    const otherFile = path.join(otherSlug, 'sid-2.jsonl');
    await fs.writeFile(otherFile, lines(user('o1', null)));
    await write(lines(user('u1', null)));
    await claudeTranscriptCache.getRecords(h.file);
    await claudeTranscriptCache.getRecords(otherFile);
    await restart(); // copies of transcripts this process has not read are removed too
    const codexCache = path.join(copyDir, 'codex-thread.json');
    await fs.writeFile(codexCache, '{}');
    const otherMeta = path.join(otherSlug, 'history-cache', 'sid-2.claude-meta');
    expect(await exists(otherMeta)).toBe(true);

    await claudeTranscriptCache.invalidateDirectory(path.join(h.root, SLUG));
    expect(await exists(copyMeta)).toBe(false);
    expect(await exists(copyRecords)).toBe(false);
    expect(await exists(codexCache)).toBe(true);
    expect(await exists(otherMeta)).toBe(true);

    await claudeTranscriptCache.invalidateDirectory(h.root);
    expect(await exists(otherMeta)).toBe(false);
    expect(await exists(path.join(otherSlug, 'history-cache', 'sid-2.claude-records'))).toBe(false);
    expect(await exists(codexCache)).toBe(true);
  });

  describe('#11 a project being relocated', () => {
    afterEach(() => relocationGate.exit('r-66-2'));

    it('reads keep to memory while the move holds the slug; the next read after it writes the copy', async () => {
      await write(lines(user('u1', null)));
      expect(relocationGate.enter({ relocationId: 'r-66-2', slugs: [SLUG], paths: [] })).toBe(true);
      expect((await expectEquivalent()).outcome).toBe('build');
      expect(await exists(copyDir)).toBe(false);
      relocationGate.exit('r-66-2');
      expect((await expectEquivalent()).outcome).toBe('hit');
      expect(await exists(copyMeta)).toBe(true);
    });

    it('settlePersists waits for a copy write in flight', async () => {
      await write(lines(user('u1', null), asst('a1', 'u1')));
      const instance = current() as unknown as { writeRecords: (...args: unknown[]) => Promise<number | null> };
      const original = instance.writeRecords.bind(instance);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const spy = vi.spyOn(instance, 'writeRecords').mockImplementationOnce(async (...args: unknown[]) => {
        await gate;
        return original(...args);
      });
      await claudeTranscriptCache.getRecords(h.file);
      let settled = false;
      const settling = claudeTranscriptCache.settlePersists().then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);
      release();
      await settling;
      spy.mockRestore();
      expect(await exists(copyMeta)).toBe(true);
    });
  });

  describe('#12 no copy', () => {
    it('below the threshold, for a path not shaped like a transcript, or with the bypass on', async () => {
      await write(lines(user('u1', null)));
      const small = new ClaudeTranscriptCache({ copyThresholdBytes: 1024 * 1024, recordsRoot: () => h.root });
      await small.getRecords(h.file);
      await small.settlePersists();
      expect(await exists(copyDir)).toBe(false);

      for (const elsewhere of [path.join(h.root, 'top.jsonl'), path.join(h.root, SLUG, 'sub', 'deep.jsonl'), path.join(h.root, SLUG, 'notes.txt')]) {
        await fs.mkdir(path.dirname(elsewhere), { recursive: true });
        await fs.writeFile(elsewhere, lines(user('x', null)));
        await claudeTranscriptCache.getRecords(elsewhere);
      }
      await claudeTranscriptCache.settlePersists();
      expect(await exists(copyDir)).toBe(false);
      expect(await exists(path.join(h.root, 'history-cache'))).toBe(false);
      expect(await exists(path.join(h.root, SLUG, 'sub', 'history-cache'))).toBe(false);

      claudeTranscriptCache.bypass = true;
      await claudeTranscriptCache.getRecords(h.file);
      claudeTranscriptCache.bypass = false;
      await claudeTranscriptCache.settlePersists();
      expect(await exists(copyDir)).toBe(false);
    });
  });

  it('#13 a copy that cannot be written leaves one warn line and the memory entry', async () => {
    await fs.writeFile(copyDir, 'a file where the folder would go');
    await write(lines(user('u1', null)));
    expect((await expectEquivalent()).outcome).toBe('build');
    expect(h.logs.warn.filter((m) => m.startsWith('transcript copy not written (memory only)'))).toHaveLength(1);
    await append(lines(asst('a1', 'u1')));
    expect((await expectEquivalent()).outcome).toBe('hit');
    // Retried with each read that moves on, never surfacing as a load error.
    expect(h.logs.warn.filter((m) => m.startsWith('transcript copy not written (memory only)'))).toHaveLength(2);
  });

  describe('#14 probe reads (the tail check) never push the conversations being worked in out', () => {
    const noCopy = (tuning: Partial<ConstructorParameters<typeof ClaudeTranscriptCache>[0]> = {}) =>
      new ClaudeTranscriptCache({ copyThresholdBytes: Infinity, recordsRoot: () => h.root, ...tuning });
    const makeFiles = async (...names: string[]) => Promise.all(names.map(async (n) => {
      const f = path.join(h.root, SLUG, `${n}.jsonl`);
      await fs.writeFile(f, lines(user(n, null)));
      return f;
    }));
    const outcomeOf = async (cache: ClaudeTranscriptCache, file: string, purpose: 'view' | 'probe' = 'view') => {
      const stats: TranscriptReadStats = { outcome: 'hit', bytesRead: 0 };
      await cache.getRecords(file, stats, { purpose, reader: purpose === 'probe' ? 'tail' : 'buffer' });
      return stats.outcome;
    };

    it('uses an entry as it stands — its place in the order does not move', async () => {
      const cache = noCopy({ maxEntries: 3 });
      const [a, b, c, d] = await makeFiles('a', 'b', 'c', 'd');
      for (const f of [a, b, c]) await outcomeOf(cache, f);
      expect(await outcomeOf(cache, a, 'probe')).toBe('hit');
      await outcomeOf(cache, d); // the oldest view entry goes — still `a`
      expect(await outcomeOf(cache, b, 'probe')).toBe('hit');
      expect(await outcomeOf(cache, a, 'probe')).toBe('build');
    });

    it('keeps one it built only where there is room, and never evicts a view entry to get in', async () => {
      const full = noCopy({ maxEntries: 2 });
      const [a, b, c] = await makeFiles('a', 'b', 'c');
      await outcomeOf(full, a);
      await outcomeOf(full, b);
      expect(await outcomeOf(full, c, 'probe')).toBe('build');
      expect(full.size).toBe(2);
      expect(await outcomeOf(full, c, 'probe')).toBe('build'); // not kept
      expect(await outcomeOf(full, a, 'probe')).toBe('hit');
      expect(await outcomeOf(full, b, 'probe')).toBe('hit');

      const roomy = noCopy({ maxEntries: 3 });
      await outcomeOf(roomy, a);
      expect(await outcomeOf(roomy, b, 'probe')).toBe('build');
      expect(await outcomeOf(roomy, b, 'probe')).toBe('hit'); // kept: there was room

      const tight = noCopy({ maxRetainedChars: 150 });
      await outcomeOf(tight, a); // ~110 chars
      expect(await outcomeOf(tight, b, 'probe')).toBe('build');
      expect(tight.size).toBe(1); // no room in the size budget either
    });

    it('goes first when a view read needs room, and a view read makes it a view entry', async () => {
      const cache = noCopy({ maxEntries: 3 });
      const [a, b, c, d, e] = await makeFiles('a', 'b', 'c', 'd', 'e');
      await outcomeOf(cache, a);
      await outcomeOf(cache, b, 'probe');
      await outcomeOf(cache, c);
      await outcomeOf(cache, d); // over the count: the probe entry goes, not the older view entry
      expect(await outcomeOf(cache, a, 'probe')).toBe('hit');
      expect(await outcomeOf(cache, b, 'probe')).toBe('build');

      const promoted = noCopy({ maxEntries: 3 });
      await outcomeOf(promoted, a);
      await outcomeOf(promoted, b, 'probe');
      expect(await outcomeOf(promoted, b)).toBe('hit'); // now a view entry, the most recent
      await outcomeOf(promoted, c);
      await outcomeOf(promoted, d); // `a` is the oldest view entry now
      expect(await outcomeOf(promoted, b, 'probe')).toBe('hit');
      expect(await outcomeOf(promoted, a, 'probe')).toBe('build');
      expect(await outcomeOf(promoted, e, 'probe')).toBe('build');
    });
  });

  describe('#15 limits and the eviction line', () => {
    it('holds 16 entries by count; each eviction leaves one INFO line naming the reader', async () => {
      const cache = new ClaudeTranscriptCache({ copyThresholdBytes: Infinity, recordsRoot: () => h.root });
      const names = Array.from({ length: 17 }, (_, i) => `f${i}`);
      const files = await Promise.all(names.map(async (n) => {
        const f = path.join(h.root, SLUG, `${n}.jsonl`);
        await fs.writeFile(f, lines(user(n, null)));
        return f;
      }));
      for (const f of files.slice(0, 16)) await cache.getRecords(f, undefined, { reader: 'buffer' });
      expect(cache.size).toBe(16);
      expect(h.logs.info.filter((m) => m.startsWith('transcriptCache: evicted'))).toEqual([]);
      await cache.getRecords(files[16], undefined, { reader: 'history-api' });
      expect(cache.size).toBe(16);
      expect(h.logs.info.filter((m) => m.startsWith('transcriptCache: evicted'))).toEqual([
        `transcriptCache: evicted ${path.resolve(files[0])} reason=count kind=view by=view:history-api`,
      ]);
    });

    it('the size budget: the newest view entry stays even alone over it, one line per eviction', async () => {
      const cache = new ClaudeTranscriptCache({ copyThresholdBytes: Infinity, recordsRoot: () => h.root, maxRetainedChars: 1300 });
      const files = await Promise.all(['p', 'q'].map(async (n) => {
        const f = path.join(h.root, SLUG, `${n}.jsonl`);
        await fs.writeFile(f, lines(user(n, null, 'x'.repeat(400))));
        return f;
      }));
      for (const f of files) await cache.getRecords(f);
      const huge = path.join(h.root, SLUG, 'huge.jsonl');
      await fs.writeFile(huge, lines(user('h', null, 'y'.repeat(2000))));
      await cache.getRecords(huge, undefined, { reader: 'buffer' });
      expect(cache.size).toBe(1);
      expect(h.logs.info.filter((m) => m.startsWith('transcriptCache: evicted'))).toEqual(
        files.map((f) => `transcriptCache: evicted ${path.resolve(f)} reason=size kind=view by=view:buffer`),
      );
    });
  });

  describe('startup sweep of copies nothing reads', () => {
    it('removes pairs whose transcript is gone, halves without their pair and temp files — not Codex caches, not a held project', async () => {
      const otherDir = path.join(h.root, 'held');
      await fs.mkdir(path.join(otherDir, 'history-cache'), { recursive: true });
      await write(lines(user('u1', null)));
      await claudeTranscriptCache.getRecords(h.file);
      await restart();

      const gonePair = ['gone.claude-records', 'gone.claude-meta'].map((n) => path.join(copyDir, n));
      const lone = path.join(copyDir, 'lonely.claude-records');
      const tmp = path.join(copyDir, `${SID}.claude-meta.tmp`);
      const codex = path.join(copyDir, 'thread.json');
      const heldOrphan = path.join(otherDir, 'history-cache', 'gone.claude-meta');
      await fs.writeFile(path.join(h.root, SLUG, 'lonely.jsonl'), lines(user('l', null)));
      for (const f of [...gonePair, lone, tmp, codex, heldOrphan]) await fs.writeFile(f, '{}');

      const removed = await claudeTranscriptCache.sweepOrphanCopies((slug) => slug === 'held');
      expect(removed).toBe(4);
      for (const f of [...gonePair, lone, tmp]) expect(await exists(f)).toBe(false);
      for (const f of [codex, heldOrphan, copyMeta, copyRecords]) expect(await exists(f)).toBe(true);
      expect(h.logs.info.some((m) => m.includes('removed 4 orphaned file(s)'))).toBe(true);
      await expectCopyServes();
    });
  });
});
