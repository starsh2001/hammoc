/**
 * ISSUE-196: Codex image cleanup round over a fixture Codex home (plain and zstd records, a
 * real history index) and a fixture Hammoc projects folder.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { CodexImageCleanupService } from '../codexImageCleanupService.js';
import { REMOVED_IMAGE_TEXT } from '../../utils/codexRolloutImageTrim.js';
import { buildImageFilename } from '../../utils/imageUtils.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const zstdOk = typeof (zlib as { zstdCompressSync?: unknown }).zstdCompressSync === 'function';

const T_PLAIN = '01a00000-0000-7000-8000-000000000001';
const T_ZST = '01a00000-0000-7000-8000-000000000002';
const T_RECENT = '01a00000-0000-7000-8000-000000000003';
const T_SOURCE = '01a00000-0000-7000-8000-000000000004';
const T_FORK = '01a00000-0000-7000-8000-000000000005';
const T_RUNNING = '01a00000-0000-7000-8000-000000000006';

const OLD = new Date('2026-12-01T00:00:00Z');
const NOW = new Date('2026-12-28T00:00:00Z').getTime();
const PNG_A = 'iVBORw0KGgo' + 'A'.repeat(80);
const PNG_B = 'iVBORw0KGgo' + 'B'.repeat(80);
const GEN = 'iVBORw0KGgo' + 'G'.repeat(3000);

let root: string;
let home: string;
let projects: string;
let genPng: string;

const meta = (id: string, extra = '') => `{"timestamp":"t","ordinal":0,"type":"session_meta","payload":{"id":"${id}"${extra}}}`;
const out = (n: number, data: string) =>
  `{"timestamp":"t","ordinal":${n},"type":"response_item","payload":{"type":"function_call_output","call_id":"c${n}","output":[{"type":"input_image","image_url":"data:image/png;base64,${data}","detail":"original"}]}}`;
const compacted = (n: number) => `{"timestamp":"t","ordinal":${n},"type":"compacted","payload":{"message":"summary","replacement_history":[]}}`;
const gen = (n: number, savedPath: string) =>
  `{"timestamp":"t","ordinal":${n},"type":"event_msg","payload":{"type":"item_completed","item":{"type":"Extension","kind":"image_gen.generation","id":"g${n}","result":"${GEN}","savedPath":${JSON.stringify(savedPath)}}}}`;

function record(id: string, lines: string[], opts: { zst?: boolean; mtime?: Date } = {}): string {
  const dir = path.join(home, 'sessions', '2026', '12', '01');
  fs.mkdirSync(dir, { recursive: true });
  const body = lines.join('\n') + '\n';
  const file = path.join(dir, `rollout-2026-12-01T00-00-00-${id}.jsonl${opts.zst ? '.zst' : ''}`);
  fs.writeFileSync(file, opts.zst ? zlib.zstdCompressSync(Buffer.from(body)) : body);
  const t = opts.mtime ?? OLD;
  fs.utimesSync(file, t, t);
  return file;
}

function readRecord(file: string): string {
  const buf = fs.readFileSync(file);
  return (file.endsWith('.zst') ? zlib.zstdDecompressSync(buf) : buf).toString('utf8');
}

function makeIndex(ids: string[]): string {
  const file = path.join(home, 'thread_history_1.sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA auto_vacuum = INCREMENTAL');
  db.exec('CREATE TABLE thread_items (thread_id TEXT, item_id TEXT, item_json TEXT)');
  db.exec('CREATE TABLE thread_history_projection_state (thread_id TEXT PRIMARY KEY, next_rollout_byte_offset INTEGER)');
  db.exec('CREATE TABLE unrelated (k TEXT)');
  for (const id of ids) {
    db.prepare('INSERT INTO thread_items VALUES (?, ?, ?)').run(id, 'i1', 'x'.repeat(50_000));
    db.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?)').run(id, 999);
  }
  db.close();
  return file;
}

function indexRows(file: string, id: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare('SELECT count(*) AS c FROM thread_items WHERE thread_id = ?').get(id) as { c: number }).c;
  } finally {
    db.close();
  }
}

function indexPages(file: string): { pageCount: number; freePages: number } {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      pageCount: (db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count,
      freePages: (db.prepare('PRAGMA freelist_count').get() as { freelist_count: number }).freelist_count,
    };
  } finally {
    db.close();
  }
}

function service(over: Partial<ConstructorParameters<typeof CodexImageCleanupService>[0]> = {}) {
  const invalidate = vi.fn(async () => undefined);
  const svc = new CodexImageCleanupService({
    codexHome: () => home,
    claudeProjectsDir: () => projects,
    isSessionStreaming: (id) => id === T_RUNNING,
    codexAnswering: () => false,
    invalidateHistoryCache: invalidate,
    backupRunning: () => false,
    lastBackupAt: async () => undefined,
    now: () => NOW,
    ...over,
  });
  return { svc, invalidate };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cleanup-'));
  home = path.join(root, 'codex');
  projects = path.join(root, 'projects');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(projects, { recursive: true });
  genPng = path.join(root, 'gen.png');
  fs.writeFileSync(genPng, Buffer.from(GEN, 'base64'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('CodexImageCleanupService', () => {
  it('cleans an idle record: pictures before the last compaction and the generated copy go, the rest stays byte-identical', async () => {
    const plain = record(T_PLAIN, [meta(T_PLAIN), out(1, PNG_A), gen(2, genPng), compacted(3), out(4, PNG_B)]);
    const index = makeIndex([T_PLAIN]);
    const before = fs.statSync(plain);
    const { svc } = service();
    await svc.start(1);
    await svc.settle();
    const state = svc.getState();
    expect(state).toMatchObject({ status: 'completed', changed: 1, imagesRemoved: 1, generatedStripped: 1, errors: [] });
    const lines = readRecord(plain).split('\n');
    expect(lines[1]).toContain(REMOVED_IMAGE_TEXT);
    expect(lines[1]).not.toContain(PNG_A);
    expect(lines[2]).toContain('"result":""');
    expect(lines[3]).toBe(compacted(3));
    expect(lines[4]).toBe(out(4, PNG_B));
    expect(state.bytesAfter).toBeLessThan(state.bytesBefore);
    // mtime kept, index rows of the thread gone (rebuilt by the engine on resume)
    expect(fs.statSync(plain).mtimeMs).toBe(before.mtimeMs);
    expect(indexRows(index, T_PLAIN)).toBe(0);
    // the dropped rows left the index mostly free pages → rewritten with its live pages only
    expect(state.historyIndexBytesFreed).toBeGreaterThan(0);
    expect(indexPages(index).freePages).toBe(0);
    expect(state.phase).toBeUndefined();
    expect(fs.readdirSync(path.dirname(plain)).filter((f) => f.includes('hammoc-trim'))).toEqual([]);
  });

  it.skipIf(!zstdOk)('cleans a zstd record and writes it back compressed', async () => {
    const zst = record(T_ZST, [meta(T_ZST), out(1, PNG_A), compacted(2)], { zst: true });
    makeIndex([]);
    const { svc } = service();
    await svc.start(1);
    await svc.settle();
    expect(svc.getState()).toMatchObject({ changed: 1, imagesRemoved: 1 });
    expect(readRecord(zst)).toContain(REMOVED_IMAGE_TEXT);
  });

  it('skips recent, answering and fork-source records, and leaves records with nothing to cut unchanged', async () => {
    record(T_RECENT, [meta(T_RECENT), out(1, PNG_A), compacted(2)], { mtime: new Date(NOW - 60_000) });
    record(T_RUNNING, [meta(T_RUNNING), out(1, PNG_A), compacted(2)]);
    const source = record(T_SOURCE, [meta(T_SOURCE), out(1, PNG_A), compacted(2)]);
    record(T_FORK, [meta(T_FORK, `,"forked_from_id":"${T_SOURCE}","history_base":{"thread_id":"${T_SOURCE}","end_byte_offset":40}`)]);
    makeIndex([]);
    const { svc } = service();
    const preview = await svc.preview(1);
    expect(preview).toMatchObject({ candidates: 1, totalRecords: 4, skipped: { recent: 1, running: 1, 'fork-source': 1 } });
    const sourceBytes = fs.readFileSync(source);
    await svc.start(1);
    await svc.settle();
    expect(svc.getState()).toMatchObject({ total: 1, done: 1, changed: 0 });
    expect(fs.readFileSync(source).equals(sourceBytes)).toBe(true);
  });

  it("drops Hammoc's copies of removed pictures only, and its parsed-history cache", async () => {
    record(T_PLAIN, [meta(T_PLAIN), out(1, PNG_A), out(2, PNG_B), compacted(3), out(4, PNG_B)]);
    makeIndex([]);
    const imageDir = path.join(projects, 'proj', 'images', T_PLAIN);
    fs.mkdirSync(imageDir, { recursive: true });
    const a = buildImageFilename(PNG_A, 'image/png')!;
    const b = buildImageFilename(PNG_B, 'image/png')!;
    fs.writeFileSync(path.join(imageDir, a), 'aaaa');
    fs.writeFileSync(path.join(imageDir, b), 'bbbb');
    fs.writeFileSync(path.join(imageDir, 'attachment.png'), 'keep');
    fs.mkdirSync(path.join(projects, 'proj', 'history-cache'), { recursive: true });
    fs.writeFileSync(path.join(projects, 'proj', 'history-cache', `${T_PLAIN}.json`), '{}');
    const { svc, invalidate } = service();
    await svc.start(1);
    await svc.settle();
    // PNG_B is still in the record after the compaction → its copy stays
    expect(fs.readdirSync(imageDir).sort()).toEqual(['attachment.png', b].sort());
    expect(svc.getState().imageCopyBytesFreed).toBe(4);
    expect(invalidate).toHaveBeenCalledWith(T_PLAIN, path.join(projects, 'proj'));
  });

  it('skips a record a conversation starts answering in before the swap', async () => {
    const plain = record(T_PLAIN, [meta(T_PLAIN), out(1, PNG_A), compacted(2)]);
    makeIndex([T_PLAIN]);
    let calls = 0;
    const { svc } = service({ isSessionStreaming: () => ++calls > 1 });
    const bytes = fs.readFileSync(plain);
    await svc.start(1);
    await svc.settle();
    expect(svc.getState()).toMatchObject({ changed: 0, skippedChanged: 1 });
    expect(fs.readFileSync(plain).equals(bytes)).toBe(true);
  });

  it('puts the original back when the index cannot be updated', async () => {
    const plain = record(T_PLAIN, [meta(T_PLAIN), out(1, PNG_A), compacted(2)]);
    const bytes = fs.readFileSync(plain);
    const failing = {
      resetThread: async () => {
        throw new Error('database is locked');
      },
      pages: async () => ({ pageSize: 4096, pageCount: 1, freePages: 0 }),
      vacuum: async () => 0,
      close: async () => undefined,
    };
    fs.writeFileSync(path.join(home, 'thread_history_1.sqlite'), '');
    const { svc } = service({ openHistoryIndex: async () => failing });
    await svc.start(1);
    await svc.settle();
    expect(svc.getState()).toMatchObject({ changed: 0, errors: [{ threadId: T_PLAIN }] });
    expect(fs.readFileSync(plain).equals(bytes)).toBe(true);
    expect(fs.readdirSync(path.dirname(plain)).filter((f) => f.includes('hammoc-trim'))).toEqual([]);
  });

  it('settles a crash mid-swap first: a temp is dropped, a lone .bak is put back', async () => {
    const plain = record(T_PLAIN, [meta(T_PLAIN)]);
    fs.writeFileSync(`${plain}.hammoc-trim.tmp`, 'partial');
    const lone = path.join(path.dirname(plain), `rollout-2026-12-01T00-00-00-${T_SOURCE}.jsonl`);
    fs.writeFileSync(`${lone}.hammoc-trim.bak`, meta(T_SOURCE) + '\n');
    makeIndex([]);
    const { svc } = service();
    await svc.start(1);
    await svc.settle();
    expect(fs.existsSync(`${plain}.hammoc-trim.tmp`)).toBe(false);
    expect(fs.readFileSync(lone, 'utf8')).toBe(meta(T_SOURCE) + '\n');
  });

  it('gives back an index that is mostly free pages even when no record changes', async () => {
    const index = makeIndex([T_SOURCE, T_FORK]);
    const db = new DatabaseSync(index);
    db.exec('DELETE FROM thread_items');
    db.close();
    const before = indexPages(index);
    expect(before.freePages).toBeGreaterThan(before.pageCount / 2);
    const { svc } = service();
    await svc.start(1);
    await svc.settle();
    expect(svc.getState()).toMatchObject({ status: 'completed', changed: 0 });
    expect(svc.getState().historyIndexBytesFreed).toBe(before.freePages * 4096);
    expect(indexPages(index).freePages).toBe(0);
  });

  it('leaves the index for a later round while a Codex conversation answers', async () => {
    record(T_PLAIN, [meta(T_PLAIN), out(1, PNG_A), compacted(2)]);
    const index = makeIndex([T_PLAIN]);
    const { svc } = service({ codexAnswering: () => true });
    await svc.start(1);
    await svc.settle();
    expect(svc.getState()).toMatchObject({ changed: 1, historyIndexBytesFreed: 0, historyIndexDeferred: true });
    expect(indexRows(index, T_PLAIN)).toBe(0);
    expect(indexPages(index).freePages).toBeGreaterThan(0);
  });

  it('refuses to start while a backup runs', async () => {
    const { svc } = service({ backupRunning: () => true });
    expect(await svc.start(1)).toEqual({ blocked: 'backup-running' });
    expect((await svc.preview(1)).blocked).toEqual({ code: 'backup-running' });
  });
});
