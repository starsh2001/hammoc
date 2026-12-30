/**
 * WeaveDoc 0.12.0 (schema 4) — what only the bundled runtime answers, read by
 * the status service and the bundled-runtime reader.
 *
 * Real-fs mkdtemp fixtures like the main suite, and the REAL bundled runtime
 * (packages/server/resources/weavedoc/<newest>): the cards are written by one
 * `truth apply` (card, evidence, history — never by hand), the judgments come
 * from its `list --json`, and the parity cases run its own `list` / `census` /
 * `status` over the same mine — a dashboard that disagreed with the runtime
 * would be a second reader giving a second answer (Epic 45 hard constraint 7).
 *
 * Covers: the originals in a material folder, coverage `- mode:` and its record
 * lines (COVERAGE-MODE), plan.md `stale_reason` and `required_truths`, the
 * inbox, `status.currentTruths` and each card's judgment, owed propagation, the
 * refusals when a location or a link leaves the project, search protocol 2 and
 * a truth's evidence through the reader, and a v3 mine nothing is asked about.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { execFileSync } from 'child_process';
import type { WeavedocStatus } from '@hammoc/shared';
import { weavedocStatusService } from '../weavedocStatusService.js';
import { readWeavedocTruthEvidence, searchWeavedoc } from '../weavedocRuntimeReader.js';
import { newestBundledVersionDir } from '../../utils/bundledMethodology.js';

let base: string;
let root: string;

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'weavedoc-rag-'));
  root = path.join(base, 'mine');
  await fs.mkdir(root);
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

async function writeFiles(files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf-8');
  }
}

const lines = (...l: string[]): string => `${l.join('\n')}\n`;

const material = (id: string, fields: Record<string, string>, body: string[]): string =>
  lines(
    '---',
    `id: ${id}`,
    `title: ${fields.title ?? id}`,
    `origin: ${fields.origin ?? 'file'}`,
    'role: 근거',
    'topics: [대금]',
    'format: md',
    `source_path: ${fields.source_path ?? `inbox/${id}.md`}`,
    'added: 2026-11-01',
    `status: ${fields.status ?? 'converted'}`,
    'summary: s',
    ...Object.entries(fields)
      .filter(([k]) => !['title', 'origin', 'source_path', 'status'].includes(k))
      .map(([k, v]) => `${k}: ${v}`),
    '---',
    ...body,
  );

const CONFIG = lines('version: 4', 'language: ko', 'paths:', '  inbox: inbox', '  materials: materials', '  truths: truths', '  documents: documents');

/** A small schema-4 mine as init + gather leave it, before its cards are applied (`applyCards`). */
function ragMine(): Record<string, string> {
  return {
    '.weavedoc/config.yaml': CONFIG,
    '.weavedoc/VERSION': lines('0.12.0'),
    'project.md': lines('---', 'version: 4', 'language: ko', '---', '', 'rag mine'),
    'materials/m001/converted.md': material('m001', { title: '1차 회의록', origin: 'conversation' }, [
      '# 1차 회의록', '', '## 1. 일정', '', '납기는 9월 30일로 한다.', '시운전은 납기 2주 전에 끝낸다.', '',
      '## 2. 대금', '', '| 항목 | 금액 |', '| --- | --- |', '| 계약금 | 3천만원 |', '| 잔금 | 7천만원 |',
    ]),
    'materials/m001/source.md': '1차 회의 원문\n',
    'materials/m002/converted.md': material('m002', { title: '계약서 초안' }, ['# 계약서', '', '## 제1조 기간', '', '본 계약의 기간은 체결일로부터 12개월로 한다.']),
    'materials/m002/source.docx': 'docx\n',
    'materials/m003/converted.md': material('m003', { title: '2차 회의록', origin: 'conversation', corrects: '[m001 §2]' }, [
      '# 2차 회의록', '', '## 1. 대금 정정', '', '잔금은 6천만원으로 정정한다.',
    ]),
    'materials/m004/converted.md': material('m004', { title: '사가' }, ['# 사가', '', '푸른 들에 바람이 분다', '우리는 함께 걷는다']),
    'truths/coverage.md': lines('# Coverage', '', '## m002 계약서 초안', '- §제1조 기간 → t001', '', '## m003 2차 회의록', '- mode: selected', '- §1 대금 정정 → t002 (문서 d1 이 쓰는 사실만)'),
    '.weavedoc-state/conflicts.json': lines(JSON.stringify({ version: 1, open: [] })),
    '.weavedoc-state/id-sequences.json': lines(JSON.stringify({ version: 1, next: { conflict: 1, material: 20, truth: 50 } })),
    '.weavedoc-state/currency-review.json': lines(JSON.stringify({ version: 1, pending: [] })),
    'documents/d1/plan.md': lines('---', 'doc_id: d1', 'doc_type: 메모', 'tone: 보고', 'status: done', 'cited_truths: [t001]', 'required_truths: [t002]', 'scope_tags: [대금]', '---'),
    'documents/d2/plan.md': lines('---', 'doc_id: d2', 'doc_type: 메모', 'tone: 보고', 'status: stale', 'stale_reason: "2026-11-07 m003 (new) — impact on this document unknown"', 'cited_truths: [t001]', 'scope_tags: [범위]', '---'),
    'inbox/3차회의록.pdf': 'pdf',
    'inbox/.DS_Store': 'x',
  };
}

const RUNTIME_ENV = (() => {
  const env = { ...process.env, WEAVEDOC_RETRIEVAL: 'off' };
  delete env.WEAVEDOC_ROOT;
  delete env.WEAVEDOC_RETRIEVAL_CONFIG;
  return env;
})();

async function runtime(...args: string[]): Promise<string> {
  const bundle = await newestBundledVersionDir('weavedoc');
  if (bundle === null) throw new Error('no bundled WeaveDoc runtime');
  return execFileSync(process.execPath, [path.join(bundle, '.weavedoc', 'bin', 'weavedoc.mjs'), '--root', root, ...args], {
    encoding: 'utf8',
    env: RUNTIME_ENV,
    windowsHide: true,
  });
}

/** The three cards, written the only way schema 4 writes one: a single `truth apply` change. */
async function applyCards(): Promise<void> {
  const put = (truth: string, card: Record<string, unknown>, material: string, location: string, quote: string) => ({
    op: 'put',
    truth,
    expect: 'absent',
    card,
    evidence: [{ role: 'primary', material, location, quote }],
  });
  const change = {
    key: 'fixture:rag',
    reason: 'fixture',
    ops: [
      put('t001', { claim: '계약 기간은 12개월', tags: ['범위'] }, 'm002', '제1조', '본 계약의 기간은 체결일로부터 12개월로 한다.'),
      put('t002', { claim: '잔금은 6천만원', tags: ['대금'] }, 'm003', '§1', '잔금은 6천만원으로 정정한다.'),
      put('t003', { claim: '사가 전문', tags: ['노래'], full_text: true }, 'm004', '§', '푸른 들에 바람이 분다\n우리는 함께 걷는다'),
    ],
  };
  const file = path.join(base, 'change.json');
  await fs.writeFile(file, JSON.stringify(change));
  await runtime('truth', 'apply', file);
}

/**
 * The mine, its cards applied, then its documents and settings — in that order:
 * a truth apply marks every document citing a changed card stale (as it should),
 * and it writes through the mine's own config.
 */
async function writeMine(files: Record<string, string> = ragMine()): Promise<void> {
  const later = (rel: string) => rel.startsWith('documents/') || rel === '.weavedoc/config.yaml';
  await writeFiles({ ...Object.fromEntries(Object.entries(files).filter(([rel]) => !later(rel))), '.weavedoc/config.yaml': CONFIG });
  await applyCards();
  await writeFiles(Object.fromEntries(Object.entries(files).filter(([rel]) => later(rel))));
}

const status = (): Promise<WeavedocStatus> => weavedocStatusService.getStatus(root);

describe('weavedocStatusService — schema-4 mine formats', () => {
  it('reads originals, coverage records, the inbox, and cards with no body', async () => {
    await writeMine();
    const res = await status();

    expect(res.parseErrors).toBeUndefined();
    const byId = new Map(res.materials.map((m) => [m.id, m]));
    expect(byId.get('m001')?.originals).toEqual(['source.md']);
    expect(byId.get('m003')?.originals).toEqual([]);
    expect(byId.get('m002')?.coverage).toEqual({ mode: 'full', lines: ['- §제1조 기간 → t001'] });
    // The mode line is not repeated in the record; the record keeps map's own words.
    expect(byId.get('m003')?.coverage).toEqual({ mode: 'selected', lines: ['- §1 대금 정정 → t002 (문서 d1 이 쓰는 사실만)'] });
    expect(byId.get('m001')?.coverage).toBeUndefined();
    // Dot-names are skipped, as `weavedoc status` counts its gather queue.
    expect(res.inbox).toEqual(['3차회의록.pdf']);
    // A card written by truth apply is frontmatter only; full text is its declaration.
    expect(res.truths.map((t) => [t.id, t.source, t.fullText])).toEqual([
      ['t001', 'm002', false],
      ['t002', 'm003', false],
      ['t003', 'm004', true],
    ]);
    expect(res.derived.counts.fullText).toBe(1);
  });

  it('reads a bad mode line as full and names it (COVERAGE-MODE)', async () => {
    await writeMine({
      ...ragMine(),
      'truths/coverage.md': lines('## m003 2차 회의록', '- mode: partial', '- §1 → t002'),
    });
    const res = await status();

    expect(res.materials.find((m) => m.id === 'm003')?.coverage?.mode).toBe('full');
    expect(res.parseErrors?.some((e) => e.code === 'COVERAGE-MODE')).toBe(true);
  });

  it("carries plan.md stale_reason, required_truths and a not-run verify.md's state verbatim", async () => {
    await writeMine({
      ...ragMine(),
      'truths/verify.md': lines('---', 'status: not-run', 'round: 0', 'verified_at:', '---', '', '## Verified units', '', '## Human queue', '- (없음)', '', '## Adjudications'),
    });
    const res = await status();

    const d1 = res.documents.find((d) => d.docId === 'd1');
    const d2 = res.documents.find((d) => d.docId === 'd2');
    expect(d2?.staleReason).toBe('2026-11-07 m003 (new) — impact on this document unknown');
    expect(d1?.staleReason).toBeUndefined();
    expect(d1?.citedTruths).toEqual(['t001']);
    expect(d1?.requiredTruths).toEqual(['t002']);
    expect(d2?.requiredTruths).toEqual([]);
    expect(res.verify.status).toBe('not-run');
    expect(res.verify.round).toBe(0);
    expect(res.verify.verifiedAt).toBeUndefined();
  });
});

describe('weavedocStatusService — the current truths, judged by the runtime', () => {
  it("maps list --json: the summary, each card's judgment, and the material debt", async () => {
    await writeMine();
    const res = await status();

    expect(res.currentTruths?.state).toBe('ok');
    const summary = res.currentTruths!.summary!;
    expect(summary.authority).toBe('standard');
    expect(summary.total).toBe(3);
    // Recorded, not verified: eligible at the standard authority, and said so.
    expect(summary.counts).toEqual({ eligible: 3, pending: 0, review: 0, unknown: 0, inflight: 0, blocked: 0, uncurated: 0, unverified: 0 });
    expect(summary.byTag.map((b) => [b.tag, b.total, b.counts.eligible])).toEqual([
      ['노래', 1, 1],
      ['대금', 1, 1],
      ['범위', 1, 1],
    ]);
    expect(summary.conflicts).toBe(0);
    expect(summary.unknownScope).toBe(0);
    // m001 holds no card and no coverage record — map's work.
    expect(summary.materials).toEqual({ live: 4, unmapped: 1, unmappedIds: ['m001'], unmappedTruncated: false, cardedWithoutRecord: 1 });
    expect(summary.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(res.currentTruths!.warnings.map((w) => w.code)).toEqual(['UNMAPPED-MATERIALS']);
    expect(res.derived.unminedMaterialIds).toEqual(['m001']);

    const t002 = res.truths.find((t) => t.id === 't002')!;
    expect(t002.judgment).toEqual({
      category: 'eligible',
      eligible: true,
      axes: { V: 'unverified', S: 'ok', C: 'settled', W: 'clean' },
      blockers: [],
      verification: { state: 'unverified', reason: 'none', limit: expect.any(String) },
      cite: { material: 'm003', title: '2차 회의록', location: '§1' },
      evidence: { count: 1, live: 1, legacy: 0 },
    });
  });

  it('agrees with the runtime list itself', async () => {
    await writeMine();
    const res = await status();
    const list = JSON.parse(await runtime('list', '--json')) as { summary: Record<string, unknown>; items: Array<{ id: string; category: string }> };

    expect(res.currentTruths?.summary?.total).toBe(list.summary.total);
    expect(res.currentTruths?.summary?.counts.eligible).toBe(list.summary.eligible);
    expect(res.currentTruths?.summary?.fingerprint).toBe(list.summary.fingerprint);
    expect(res.truths.map((t) => [t.id, t.judgment?.category])).toEqual(list.items.map((i) => [i.id, i.category]));
  });

  it('reads a mine larger than the CLI page cap (500) whole, in one judgment', async () => {
    const n = 501;
    const facts = Array.from({ length: n }, (_, i) => `사실 번호 ${i + 1} 은 확정이다.`);
    await writeFiles({
      ...ragMine(),
      'materials/m009/converted.md': material('m009', { title: '긴 목록' }, ['# 목록', '', ...facts]),
      '.weavedoc-state/id-sequences.json': JSON.stringify({ version: 1, next: { conflict: 1, material: 20, truth: 1000 } }),
    });
    const change = {
      key: 'fixture:long',
      reason: 'fixture',
      ops: facts.map((quote, i) => ({
        op: 'put',
        truth: `t${String(i + 100).padStart(3, '0')}`,
        expect: 'absent',
        card: { claim: `사실 ${i + 1}`, tags: ['목록'] },
        evidence: [{ role: 'primary', material: 'm009', location: '§', quote }],
      })),
    };
    await fs.writeFile(path.join(base, 'long.json'), JSON.stringify(change));
    await runtime('truth', 'apply', path.join(base, 'long.json'));

    const res = await status();

    expect(res.currentTruths?.state).toBe('ok');
    expect(res.currentTruths?.summary?.total).toBe(n);
    expect(res.truths).toHaveLength(n);
    // The cards past the CLI's 500-card page carry their judgment too.
    expect(res.truths.every((t) => t.judgment?.category === 'eligible')).toBe(true);
  }, 120_000);

  it('carries a pending card as the runtime judges it — contested, never a fact', async () => {
    await writeMine({
      ...ragMine(),
      '.weavedoc-state/conflicts.json': JSON.stringify({
        version: 1,
        open: [{ id: 'c001', targets: ['t002'], candidates: [{ claim: '잔금은 7천만원', source: 'm001', location: '§2', tags: ['대금'] }], created: '2026-11-08' }],
      }),
    });
    const res = await status();

    expect(res.currentTruths?.summary?.counts.pending).toBe(1);
    expect(res.currentTruths?.summary?.conflicts).toBe(1);
    expect(res.truths.find((t) => t.id === 't002')?.judgment).toMatchObject({
      category: 'pending',
      eligible: false,
      conflicts: ['c001'],
    });
  });

  it('reads a verify.md whose judged pairs cannot be read as unknown — never as no pairs', async () => {
    await writeMine({
      ...ragMine(),
      // A verify.md with no `## Adjudications` section: which facts stand in a pair is unknown.
      'truths/verify.md': lines('---', 'status: not-run', 'round: 0', '---', '', '# Verify', '', '## Verified units'),
    });
    const res = await status();

    expect(res.currentTruths).toMatchObject({ state: 'unknown', reason: 'relations-unreadable' });
    expect(res.truths.every((t) => t.judgment === undefined)).toBe(true);
    expect(res.parseErrors?.some((e) => e.source === 'runtime' && e.file === 'truths/verify.md')).toBe(true);
    const answer = await searchWeavedoc(root, '잔금');
    expect(answer).toMatchObject({ ok: false, reason: 'relations-unreadable' });
  });
});

describe('weavedocStatusService — propagation, from the runtime', () => {
  it('reads propagation whenever there are documents — with no record yet, nothing is owed, as status says', async () => {
    await writeMine();
    const res = await status();

    // A first run would mark every document once and write the record …
    expect(res.propagation?.state).toBe('ok');
    expect(res.propagation?.recordAbsent).toBe(true);
    expect(res.propagation?.documents.map((d) => d.docId).sort()).toEqual(['d1', 'd2']);
    // … but the runtime's status does not ask for it: no material answers from its own lines.
    expect(res.propagation?.owed).toBe(false);
    expect(res.derived.openItems.propagationOwed).toBe(false);
    expect((await runtime('status')).includes('propagation owed')).toBe(false);
  });

  it("owes a run once a document's grounding material changes after a propagation, and agrees with status", async () => {
    await writeMine();
    await runtime('propagate');
    // t001 (cited by d1 and d2) is grounded on m002.
    const m002 = path.join(root, 'materials', 'm002', 'converted.md');
    await fs.writeFile(m002, (await fs.readFile(m002, 'utf8')).replace('12개월', '18개월'));
    const res = await status();

    expect(res.propagation).toMatchObject({ state: 'ok', owed: true, recordAbsent: false, changes: ['m002'] });
    expect(res.propagation?.documents.map((d) => d.docId).sort()).toEqual(['d1', 'd2']);
    expect(res.derived.openItems.propagationOwed).toBe(true);
    expect((await runtime('status')).includes('propagation owed')).toBe(true);
  });

  it('asks nothing about propagation with no documents', async () => {
    const mine = ragMine();
    delete mine['documents/d1/plan.md'];
    delete mine['documents/d2/plan.md'];
    await writeMine(mine);
    const res = await status();

    expect(res.propagation?.state).toBe('not-applicable');
    expect(res.derived.openItems.propagationOwed).toBe(false);
  });

  it('refuses runtime reads when a configured location leaves the project — unknown, not zero', async () => {
    await writeMine();
    await writeFiles({ '.weavedoc/config.yaml': lines('version: 4', 'language: ko', 'paths:', '  materials: ../elsewhere') });

    expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'outside-project' });
    const res = await status();
    expect(res.currentTruths).toMatchObject({ state: 'unknown', reason: 'outside-project' });
    expect(res.propagation?.state).toBe('unknown');
    expect(res.derived.openItems.propagationOwed).toBeNull();
  });
});

describe('weavedocStatusService — a v3 mine is refused, and the runtime is not asked', () => {
  it('reports migration-required with the migrate v4 path; a direct read gets the runtime refusal', async () => {
    const mine = ragMine();
    mine['.weavedoc/config.yaml'] = mine['.weavedoc/config.yaml'].replace('version: 4', 'version: 3');
    mine['project.md'] = mine['project.md'].replace('version: 4', 'version: 3');
    mine['truths/t001.md'] = lines('---', 'id: t001', 'claim: 계약 기간은 12개월', 'source: m002', 'location: 제1조', 'tags: [범위]', '---', '> 본 계약의 기간은 체결일로부터 12개월로 한다.');
    await writeFiles(mine);

    const res = await status();
    expect(res.mineVersion).toMatchObject({ state: 'migration-required', code: 'VER-V3-MIGRATE' });
    expect(res.truths).toEqual([]);
    expect(res.currentTruths).toBeUndefined();
    expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'not-supported' });
    // The endpoint never gets this far (runtimeAccess refuses first); the reader alone still
    // reads the runtime's empty stdout + stderr as a failure with its words — never an empty answer.
    const answer = await searchWeavedoc(root, '기간');
    expect(answer).toMatchObject({ ok: false, reason: 'failed' });
    expect(!answer.ok && answer.message).toContain('schema v3');
  });
});

describe('weavedocStatusService — what the runtime would read is checked before it is asked', () => {
  let outside: string;

  beforeEach(async () => {
    outside = await fs.mkdtemp(path.join(os.tmpdir(), 'weavedoc-rag-outside-'));
    await fs.mkdir(path.join(outside, 'm009'), { recursive: true });
    await fs.writeFile(path.join(outside, 'm009', 'converted.md'), material('m009', {}, ['OUTSIDE_SECRET_47']));
  });

  afterEach(async () => {
    // Every junction a case planted is unlinked inside that case (finally), by its exact path,
    // before the mine is removed — removal never walks into the folder a junction points at.
    // The outside folder must still hold what the case wrote; then it goes too.
    expect(await fs.readFile(path.join(outside, 'm009', 'converted.md'), 'utf8')).toContain('OUTSIDE_SECRET_47');
    await fs.rm(outside, { recursive: true, force: true });
  });

  const plant = async (target: string, link: string, run: () => Promise<void>) => {
    await fs.symlink(target, link, 'junction');
    try {
      await run();
    } finally {
      await fs.unlink(link);
    }
  };

  it('reads the locations the runtime reads — a location key under another section that leaves the project refuses', async () => {
    const rel = path.relative(root, outside).replace(/\\/g, '/');
    await writeMine({
      ...ragMine(),
      '.weavedoc/config.yaml': lines('version: 4', 'language: ko', 'other:', `  materials: ${rel}`, 'paths:', '  materials: materials'),
    });

    expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'outside-project' });
    const res = await status();
    // This reader still lists paths.materials; the runtime-backed answers stay unknown.
    expect(res.materials.map((m) => m.id)).toContain('m001');
    expect(res.currentTruths?.state).toBe('unknown');
    expect(res.propagation?.state).toBe('unknown');
    expect(res.derived.openItems.propagationOwed).toBeNull();
  });

  it('refuses, as config-diverges, a runtime location inside the project that is not the one listed here', async () => {
    await writeMine({
      ...ragMine(),
      '.weavedoc/config.yaml': lines('version: 4', 'language: ko', 'other:', '  materials: elsewhere', 'paths:', '  materials: materials'),
    });

    expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'config-diverges' });
    const res = await status();
    expect(res.currentTruths).toMatchObject({ state: 'unknown', reason: 'config-diverges' });
    expect(res.parseErrors?.some((e) => e.source === 'runtime' && e.message.includes('line by line'))).toBe(true);
  });

  it('refuses when a material folder is a link leaving the project, and never returns its text', async () => {
    await writeMine();
    await plant(path.join(outside, 'm009'), path.join(root, 'materials', 'm009'), async () => {
      expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'outside-project' });
      const res = await status();
      expect(JSON.stringify(res)).not.toContain('OUTSIDE_SECRET_47');
      expect(res.currentTruths).toMatchObject({ state: 'unknown', reason: 'outside-project' });
      expect(res.propagation?.state).toBe('unknown');
      expect(res.parseErrors?.some((e) => e.file === 'materials/m009' && e.message.includes('is a link'))).toBe(true);
    });
  });

  it("refuses when the truths' evidence folder is a link leaving the project — the runtime would read every quote there", async () => {
    await writeMine();
    await fs.rename(path.join(root, 'truths', 'evidence'), path.join(outside, 'evidence'));
    await plant(path.join(outside, 'evidence'), path.join(root, 'truths', 'evidence'), async () => {
      expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'outside-project' });
      expect((await status()).currentTruths).toMatchObject({ state: 'unknown', reason: 'outside-project' });
    });
  });

  it("refuses when the runtime's card-heads cache folder is a link leaving the project — search would write there", async () => {
    await writeMine();
    await fs.mkdir(path.join(outside, 'cache'), { recursive: true });
    await plant(path.join(outside, 'cache'), path.join(root, '.weavedoc-cache'), async () => {
      expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'outside-project' });
    });
  });

  it('reads a state folder that is a link leaving the project as unreadable — unknown, not its contents', async () => {
    await writeMine();
    await fs.rm(path.join(root, '.weavedoc-state'), { recursive: true, force: true });
    await fs.writeFile(
      path.join(outside, 'conflicts.json'),
      JSON.stringify({ version: 1, open: [{ id: 'c001', targets: [], candidates: [{ claim: 'OUTSIDE_SECRET_47', source: 'm001' }], created: '2026-11-08' }] }),
    );
    await plant(outside, path.join(root, '.weavedoc-state'), async () => {
      const res = await status();
      expect(res.machineState.conflictsState).toBe('unknown');
      expect(res.derived.openItems.conflicts).toBeNull();
      expect(res.currentTruths?.state).toBe('unknown');
      expect(JSON.stringify(res)).not.toContain('OUTSIDE_SECRET_47');
      expect(res.parseErrors?.some((e) => e.file === '.weavedoc-state/conflicts.json' && e.message.includes('outside the project'))).toBe(true);
    });
  });

  it('never reads a config.yaml behind a link leaving the project — not its values, not its text in an error', async () => {
    await writeMine();
    await fs.rm(path.join(root, '.weavedoc'), { recursive: true, force: true });
    await fs.mkdir(path.join(outside, 'wd'));
    await fs.writeFile(path.join(outside, 'wd', 'config.yaml'), lines('version: 4', 'language: OUTSIDE_SECRET_47', 'api_token: PRIVATE_TOKEN_47: bad'));
    await fs.writeFile(path.join(outside, 'wd', 'VERSION'), lines('0.12.0'));
    await plant(path.join(outside, 'wd'), path.join(root, '.weavedoc'), async () => {
      expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'outside-project' });
      const text = JSON.stringify(await status());
      expect(text).not.toContain('OUTSIDE_SECRET_47');
      expect(text).not.toContain('PRIVATE_TOKEN_47');
      expect(text).toContain('outside the project');
    });
  });

  it('reads a truths folder behind a link as unknown judgments — never zero', async () => {
    await writeMine();
    await fs.rm(path.join(root, 'truths'), { recursive: true, force: true });
    await fs.mkdir(path.join(outside, 'truths'));
    await fs.writeFile(path.join(outside, 'truths', 't001.md'), lines('---', 'id: t001', 'claim: OUTSIDE_SECRET_47', 'source: m001', 'tags: [a]', '---'));
    await plant(path.join(outside, 'truths'), path.join(root, 'truths'), async () => {
      const res = await status();
      expect(res.truths).toEqual([]);
      expect(res.currentTruths).toMatchObject({ state: 'unknown', reason: 'outside-project' });
      expect(JSON.stringify(res)).not.toContain('OUTSIDE_SECRET_47');
    });
  });

  it('asks the runtime when a material folder links inside the project — it follows the link', async () => {
    await writeMine({
      ...ragMine(),
      'elsewhere-inside/m010/converted.md': material('m010', {}, ['# 메모', '', '잔금은 회의 뒤 정한다.']),
    });
    await plant(path.join(root, 'elsewhere-inside', 'm010'), path.join(root, 'materials', 'm010'), async () => {
      expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: true });
      const res = await status();
      // Not listed here, but the runtime counts it: no card and no record — map's work.
      expect(res.materials.map((m) => m.id)).not.toContain('m010');
      expect(res.currentTruths?.summary?.materials?.unmappedIds).toEqual(['m001', 'm010']);
      expect(res.derived.unminedMaterialIds).toEqual(['m001', 'm010']);
      expect(res.parseErrors?.some((e) => e.file === 'materials/m010' && e.message.includes('is a link'))).toBe(true);
    });
  });

  it("never reads a ledger the mine's schema names outside its folder — the runtime refuses the name", async () => {
    const bundle = await newestBundledVersionDir('weavedoc');
    const schema = await fs.readFile(path.join(bundle!, '.weavedoc', 'schema'), 'utf8');
    expect(schema).toMatch(/^verify\.ledger\.file: verify-ledger\.tsv$/m);
    await writeMine();
    await fs.writeFile(path.join(outside, 'outside.tsv'), 't001\tOUTSIDE_SECRET_47\tfailed\n');
    const rel = path.relative(path.join(root, 'truths'), path.join(outside, 'outside.tsv')).replace(/\\/g, '/');
    await writeFiles({ '.weavedoc/schema': schema.replace(/^verify\.ledger\.file: .*$/m, `verify.ledger.file: ${rel}`) });
    // A name that is not one file name is refused by the runtime's own gate before it opens anything.
    const answer = await searchWeavedoc(root, '잔금');
    expect(answer).toMatchObject({ ok: false, reason: 'failed' });
    expect(!answer.ok && answer.message).toContain('is not one file name');
    const evidence = await readWeavedocTruthEvidence(root, 't002');
    expect(evidence).toMatchObject({ ok: false, reason: 'failed' });
    expect(!evidence.ok && evidence.message).toContain('is not one file name');
    expect(JSON.stringify(await status())).not.toContain('OUTSIDE_SECRET_47');
  });

  it.each([
    // A comment closing on a later line leaves the rest of that line live.
    ['the text after a closing -->', ['## m003 2차', '<!-- why', '--> - mode: selected', '- §1 → t002'], 'selected', { full: 0, selected: 1 }],
    // A comment inside a word is blanked, not cut out: `mo` + `de` is no `mode`.
    ['a comment inside the key', ['## m003 2차', '- mo<!-- why -->de: selected', '- §1 → t002'], 'full', { full: 1, selected: 0 }],
    // A blank standing where a comment was is no heading separator.
    ['a comment as the heading separator', ['##<!-- why --> m003', '- mode: selected', '- §1 → t002'], undefined, { full: 0, selected: 0 }],
    // The first section of a material decides its mode, even an empty one.
    ['an empty first section', ['## m003', '', '## m003', '- mode: selected', '- §1 → t002'], 'full', { full: 1, selected: 0 }],
  ] as const)('reads coverage with %s the way census does', async (_case, coverage, mode, counts) => {
    await writeMine({ ...ragMine(), 'truths/coverage.md': lines(...coverage) });
    const res = await status();

    expect(res.materials.find((m) => m.id === 'm003')?.coverage?.mode).toBe(mode);
    expect(res.derived.coverage).toEqual(counts);
    expect(res.parseErrors?.some((e) => e.code === 'COVERAGE-MODE') ?? false).toBe(false);
    // census prints its coverage split only when a selected record exists.
    const census = await runtime('census');
    if (counts.selected > 0) expect(census).toMatch(new RegExp(`coverage\\s+${counts.full} full · ${counts.selected} selected`));
    else expect(census).not.toMatch(/coverage\s+\d+ full · \d+ selected/);
  });

  // Off Windows a `\` is an ordinary character of a name (the runtime's `fwd` rewrites it on
  // Windows only), so this runs only off Windows (the integration image checks it on Linux too).
  it.runIf(process.platform !== 'win32')('never opens a name holding a backslash, and reads a backslash location as written', async () => {
    await writeMine();
    // A name that once read as a path out of the mine (`x\..\..\..\elsewhere\m009`): the runtime
    // takes no such entry as a material (isOneName), and this dashboard names it instead of listing it.
    await fs.mkdir(path.join(root, 'materials', 'x'));
    const name = `x\\..\\..\\..\\${path.basename(outside)}\\m009`;
    await fs.writeFile(path.join(root, 'materials', name), '');
    const res = await status();
    expect(res.parseErrors?.some((e) => e.code === 'ENTRY-NAME' && e.file === `materials/${name}`)).toBe(true);
    expect(JSON.stringify(res)).not.toContain('OUTSIDE_SECRET_47');
    const found = await searchWeavedoc(root, 'OUTSIDE_SECRET_47');
    expect(found.ok && found.noneFound).toBe(true);
    await fs.rm(path.join(root, 'materials', name));

    // An absolute location written with a `\` is another folder.
    const absolute = `/${root.slice(1).replace('/', '\\')}/materials`;
    await writeFiles({ '.weavedoc/config.yaml': lines('version: 4', 'language: ko', 'other:', `  materials: ${absolute}`, 'paths:', '  materials: materials') });
    expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'outside-project' });
  });
});

describe('weavedocRuntimeReader — search (protocol 2) and a truth evidence', () => {
  it('maps the search packet: eligible facts with their judgment, lanes as the runtime words them', async () => {
    await writeMine();
    const answer = await searchWeavedoc(root, '잔금');

    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.query).toBe('잔금');
    expect(answer.authority).toBe('standard');
    expect(answer.lanes).toEqual({ lexical: 'ran', semantic: 'off' });
    expect(answer.facts.map((f) => f.id)).toEqual(['t002']);
    expect(answer.facts[0]).toMatchObject({
      claim: '잔금은 6천만원',
      tags: ['대금'],
      provenance: 'stated',
      asOf: null,
      assumptions: null,
      derivedFrom: null,
      fullText: null,
      category: 'eligible',
      eligible: true,
      axes: { V: 'unverified', S: 'ok', C: 'settled', W: 'clean' },
      cite: { material: 'm003', title: '2차 회의록', location: '§1' },
      relations: [],
    });
    expect(answer.counts).toEqual({ cards: 3, matched: 1, eligibleMatched: 1, pendingMatched: 0, blockedMatched: 0, unknownScopeMatched: 0 });
    expect(answer.truncated).toEqual({ pending: false, blocked: false, unknownScope: false });
    expect(answer.noneFound).toBe(false);
    // A material's own lines answer nothing on schema 4: m001's "잔금 | 7천만원" is not here.
    expect(JSON.stringify(answer)).not.toContain('7천만원');
  });

  it("carries an adopted full-text artifact's exact bytes", async () => {
    await writeMine();
    const answer = await searchWeavedoc(root, '사가');

    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.facts.map((f) => [f.id, f.fullText])).toEqual([['t003', '푸른 들에 바람이 분다\n우리는 함께 걷는다']]);
  });

  it('lists a contested card as pending — a reference, never a fact — with its conflict', async () => {
    await writeMine({
      ...ragMine(),
      '.weavedoc-state/conflicts.json': JSON.stringify({
        version: 1,
        open: [{ id: 'c001', targets: ['t002'], candidates: [{ claim: '잔금은 7천만원', source: 'm001', location: '§2', tags: ['대금'] }], created: '2026-11-08', note: '잔금 다툼' }],
      }),
    });
    const answer = await searchWeavedoc(root, '잔금');

    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.facts).toEqual([]);
    expect(answer.pending).toEqual([
      { id: 't002', category: 'pending', axes: { V: 'unverified', S: 'ok', C: 'contested', W: 'clean' }, blockers: expect.any(Array), conflicts: ['c001'] },
    ]);
    expect(answer.conflicts).toEqual([{ id: 'c001', targets: ['t002'], candidates: 1, tags: ['대금'], note: '잔금 다툼' }]);
    expect(answer.counts.pendingMatched).toBe(1);
  });

  it('carries the other side of a [record] pair with the fact, by the ruling, not by its rank', async () => {
    await writeMine({
      ...ragMine(),
      'truths/verify.md': lines('---', 'status: not-run', 'round: 0', 'verified_at:', '---', '', '# Verify', '', '## Adjudications', '- [record] t001 ↔ t002 — 기간과 잔금은 함께 둔다'),
    });
    const answer = await searchWeavedoc(root, '체결일로부터 12개월');

    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const t001 = answer.facts.find((f) => f.id === 't001');
    expect(t001?.relations).toEqual([{ verdict: 'record', with: ['t002'], tighter: null, issue: '기간과 잔금은 함께 둔다' }]);
    expect(answer.related).toEqual([expect.objectContaining({ id: 't002', claim: '잔금은 6천만원', via: { verdict: 'record', with: 't001' } })]);
  });

  it('never runs the embedding command a project names', async () => {
    // A command that would leave a mark if it ran.
    const mark = path.join(base, 'embed-ran.txt');
    await writeMine({
      ...ragMine(),
      '.weavedoc-retrieval.json': JSON.stringify({
        embed: { command: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(mark)}, 'x')`], model: 'm', revision: 'r', dim: 2 },
      }),
    });
    const answer = await searchWeavedoc(root, '잔금');

    expect(answer.ok).toBe(true);
    if (answer.ok) expect(answer.lanes.semantic).toBe('off');
    await expect(fs.access(mark)).rejects.toThrow();
  });

  it('refuses a search over a conflict ledger the runtime cannot read, as conflicts-unreadable', async () => {
    await writeMine();
    await writeFiles({ '.weavedoc-state/conflicts.json': '{ "version": 1, "open": [{ "id": "c001", "note_typo": 1 }] }\n' });
    const answer = await searchWeavedoc(root, '잔금');
    expect(answer).toMatchObject({ ok: false, reason: 'conflicts-unreadable' });
  });

  it('refuses an empty query, a NUL, and a malformed truth id without asking the runtime', async () => {
    expect(await searchWeavedoc(root, '  --  ')).toEqual({ ok: false, reason: 'invalid-request' });
    expect(await searchWeavedoc(root, 'a\u0000b')).toEqual({ ok: false, reason: 'invalid-request' });
    expect(await readWeavedocTruthEvidence(root, '../t001')).toEqual({ ok: false, reason: 'invalid-request' });
    expect(await readWeavedocTruthEvidence(root, 'm001')).toEqual({ ok: false, reason: 'invalid-request' });
  });

  it("maps a truth's evidence: each entry with its state, an audit read", async () => {
    await writeMine();
    const answer = await readWeavedocTruthEvidence(root, 't001');

    expect(answer).toEqual({
      ok: true,
      id: 't001',
      claim: '계약 기간은 12개월',
      grounding: { state: 'ok', reasons: [] },
      readable: true,
      entries: [
        {
          id: 'e1',
          role: 'primary',
          material: 'm002',
          location: '제1조',
          anchor: ['계약서', '제1조 기간'],
          quote: '본 계약의 기간은 체결일로부터 12개월로 한다.',
          state: 'ok',
          reasons: [],
        },
      ],
    });
  });

  it("reads a correction aimed at a card's material as the runtime does — the entry needs a check", async () => {
    await writeMine();
    // A later material correcting the section t001's quote sits under.
    await writeFiles({
      'materials/m005/converted.md': material('m005', { title: '수정 계약', corrects: '[m002 §제1조 기간]' }, ['# 수정', '', '기간은 24개월로 한다.']),
    });
    const answer = await readWeavedocTruthEvidence(root, 't001');

    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.grounding.state).toBe('check');
    expect(answer.entries[0].state).toBe('check');
    // And the status sees the same card as cleanup debt, not a fact.
    expect((await status()).truths.find((t) => t.id === 't001')?.judgment?.category).toBe('uncurated');
  });

  it('answers a card that does not exist as a failure with the runtime reason', async () => {
    await writeMine();
    const answer = await readWeavedocTruthEvidence(root, 't099');

    expect(answer).toMatchObject({ ok: false, reason: 'failed' });
    expect(!answer.ok && answer.message).toContain('not a current truth');
  });
});
