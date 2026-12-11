/**
 * WeaveDoc 0.11.0 — the RAG mine's new formats, read by the status service and
 * the bundled-runtime reader.
 *
 * Real-fs mkdtemp fixtures like the main suite, and the REAL bundled runtime
 * (packages/server/resources/weavedoc/<newest>): the effects and propagation
 * answers come from it, and the parity cases run its own `census` / `status`
 * over the same mine — a dashboard that disagreed with census would be a second
 * reader giving a second answer (Epic 45 hard constraint 7).
 *
 * Covers: `answer_basis` (fragments · truths · absent · unknown), the originals
 * in a material folder, coverage `- mode:` and its record lines (COVERAGE-MODE),
 * plan.md `stale_reason`, the inbox, verify.md `not-run`, fragments-basis
 * materials never owed and listed apart, displacement state and owed
 * propagation from the runtime, the refusal when a location leaves the project,
 * search and a material's fragments through the reader.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { execFileSync } from 'child_process';
import type { WeavedocStatus } from '@hammoc/shared';
import { weavedocStatusService } from '../weavedocStatusService.js';
import { readWeavedocMaterialFragments, searchWeavedoc } from '../weavedocRuntimeReader.js';
import { newestBundledVersionDir } from '../../utils/bundledMethodology.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'weavedoc-rag-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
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

/** A small 0.11.0 mine: two fragments-basis materials, one pre-0.11 material, a selected record, a stale document. */
function ragMine(): Record<string, string> {
  return {
    '.weavedoc/config.yaml': lines('version: 3', 'language: ko', 'paths:', '  inbox: inbox', '  materials: materials', '  truths: truths', '  documents: documents'),
    '.weavedoc/VERSION': lines('0.11.0'),
    'project.md': lines('---', 'version: 3', 'language: ko', '---', '', 'rag mine'),
    'materials/m001/converted.md': material('m001', { title: '1차 회의록', origin: 'conversation', answer_basis: 'fragments' }, [
      '# 1차 회의록', '', '## 1. 일정', '', '납기는 9월 30일로 한다.', '시운전은 납기 2주 전에 끝낸다.', '',
      '## 2. 대금', '', '| 항목 | 금액 |', '| --- | --- |', '| 계약금 | 3천만원 |', '| 잔금 | 7천만원 |',
    ]),
    'materials/m001/source.md': '1차 회의 원문\n',
    'materials/m002/converted.md': material('m002', { title: '계약서 초안' }, ['# 계약서', '', '## 제1조 기간', '', '본 계약의 기간은 체결일로부터 12개월로 한다.']),
    'materials/m002/source.docx': 'docx\n',
    'materials/m003/converted.md': material('m003', { title: '2차 회의록', origin: 'conversation', answer_basis: 'fragments', corrects: '[m001 §2]' }, [
      '# 2차 회의록', '', '## 1. 대금 정정', '', '잔금은 6천만원으로 정정한다.',
    ]),
    'truths/t001.md': lines('---', 'id: t001', 'claim: 계약 기간은 12개월', 'source: m002', 'location: 제1조', 'tags: [범위]', '---', '> 본 계약의 기간은 체결일로부터 12개월로 한다.'),
    'truths/t002.md': lines('---', 'id: t002', 'claim: 잔금은 6천만원', 'source: m003', 'location: §1', 'tags: [대금]', '---', '> 잔금은 6천만원으로 정정한다.'),
    'truths/coverage.md': lines('# Coverage', '', '## m002 계약서 초안', '- §제1조 기간 → t001', '', '## m003 2차 회의록', '- mode: selected', '- §1 대금 정정 → t002 (문서 d1 이 쓰는 사실만)'),
    '.weavedoc-state/conflicts.json': '{ "version": 1, "open": [] }\n',
    '.weavedoc-state/id-sequences.json': '{}\n',
    'documents/d1/plan.md': lines('---', 'doc_id: d1', 'doc_type: 메모', 'tone: 보고', 'status: done', 'cited_truths: [t001, t002]', 'scope_tags: [대금]', '---'),
    'documents/d2/plan.md': lines('---', 'doc_id: d2', 'doc_type: 메모', 'tone: 보고', 'status: stale', 'stale_reason: "2026-11-07 m003 (new) — impact on this document unknown"', 'cited_truths: [t001]', 'scope_tags: [범위]', '---'),
    'inbox/3차회의록.pdf': 'pdf',
    'inbox/.DS_Store': 'x',
  };
}

const status = (): Promise<WeavedocStatus> => weavedocStatusService.getStatus(root);

async function runtime(...args: string[]): Promise<string> {
  const bundle = await newestBundledVersionDir('weavedoc');
  if (bundle === null) throw new Error('no bundled WeaveDoc runtime');
  const env = { ...process.env, WEAVEDOC_RETRIEVAL: 'off' };
  delete env.WEAVEDOC_ROOT;
  return execFileSync(process.execPath, [path.join(bundle, '.weavedoc', 'bin', 'weavedoc.mjs'), '--root', root, ...args], {
    encoding: 'utf8',
    env,
    windowsHide: true,
  });
}

describe('weavedocStatusService — WeaveDoc 0.11.0 formats', () => {
  it('reads answer_basis, originals, coverage records and the inbox', async () => {
    await writeFiles(ragMine());
    const res = await status();

    const byId = new Map(res.materials.map((m) => [m.id, m]));
    expect(byId.get('m001')?.answerBasis).toBe('fragments');
    // No answer_basis: a material older than the field answers through its cards.
    expect(byId.get('m002')?.answerBasis).toBe('truths');
    expect(byId.get('m001')?.originals).toEqual(['source.md']);
    expect(byId.get('m003')?.originals).toEqual([]);
    expect(byId.get('m002')?.coverage).toEqual({ mode: 'full', lines: ['- §제1조 기간 → t001'] });
    // The mode line is not repeated in the record; the record keeps map's own words.
    expect(byId.get('m003')?.coverage).toEqual({ mode: 'selected', lines: ['- §1 대금 정정 → t002 (문서 d1 이 쓰는 사실만)'] });
    expect(byId.get('m001')?.coverage).toBeUndefined();
    // Dot-names are skipped, as `weavedoc status` counts its gather queue.
    expect(res.inbox).toEqual(['3차회의록.pdf']);
  });

  it('never counts a fragments-basis material as owed extraction, and lists it apart', async () => {
    await writeFiles(ragMine());
    const res = await status();

    expect(res.derived.unminedMaterialIds).toEqual([]);
    expect(res.derived.answerableMaterialIds).toEqual(['m001']);
    expect(res.derived.counts.fragmentsBasis).toBe(2);
    expect(res.derived.coverage).toEqual({ full: 1, selected: 1 });
  });

  it('keeps a pre-0.11 material without answer_basis owed when it has no card and no record', async () => {
    await writeFiles({
      ...ragMine(),
      'materials/m004/converted.md': material('m004', { title: '옛 자료' }, ['본문']),
    });
    const res = await status();

    expect(res.derived.unminedMaterialIds).toEqual(['m004']);
    expect(res.derived.answerableMaterialIds).toEqual(['m001']);
  });

  it('reads an unknown answer_basis word as truths and names it (MAT-ENUM)', async () => {
    await writeFiles({
      ...ragMine(),
      'materials/m004/converted.md': material('m004', { answer_basis: 'frags' }, ['본문']),
    });
    const res = await status();

    expect(res.materials.find((m) => m.id === 'm004')?.answerBasis).toBe('truths');
    expect(res.parseErrors?.some((e) => e.code === 'MAT-ENUM' && e.message.includes("answer_basis 'frags'"))).toBe(true);
  });

  it('reads a bad mode line as full and names it (COVERAGE-MODE)', async () => {
    await writeFiles({
      ...ragMine(),
      'truths/coverage.md': lines('## m003 2차 회의록', '- mode: partial', '- §1 → t002'),
    });
    const res = await status();

    expect(res.materials.find((m) => m.id === 'm003')?.coverage?.mode).toBe('full');
    expect(res.parseErrors?.some((e) => e.code === 'COVERAGE-MODE')).toBe(true);
  });

  it("carries plan.md stale_reason and a not-run verify.md's state verbatim", async () => {
    await writeFiles({
      ...ragMine(),
      'truths/verify.md': lines('---', 'status: not-run', 'round: 0', 'verified_at:', '---', '', '## Verified units', '', '## Human queue', '- (없음)', '', '## Adjudications'),
    });
    const res = await status();

    expect(res.documents.find((d) => d.docId === 'd2')?.staleReason).toBe(
      '2026-11-07 m003 (new) — impact on this document unknown',
    );
    expect(res.documents.find((d) => d.docId === 'd1')?.staleReason).toBeUndefined();
    expect(res.verify.status).toBe('not-run');
    expect(res.verify.round).toBe(0);
    expect(res.verify.verifiedAt).toBeUndefined();
  });
});

describe('weavedocStatusService — what only the bundled runtime answers (0.11.0)', () => {
  it('reads owed propagation for a mine with fragments materials and no record', async () => {
    await writeFiles(ragMine());
    const res = await status();

    expect(res.propagation.state).toBe('ok');
    expect(res.propagation.owed).toBe(true);
    expect(res.propagation.recordAbsent).toBe(true);
    expect(res.propagation.documents.map((d) => d.docId).sort()).toEqual(['d1', 'd2']);
    expect(res.derived.openItems.propagationOwed).toBe(true);
  });

  it('asks the runtime nothing on a card-only mine', async () => {
    const mine = ragMine();
    delete mine['materials/m001/converted.md'];
    delete mine['materials/m003/converted.md'];
    delete mine['truths/t002.md'];
    await writeFiles(mine);
    const res = await status();

    expect(res.effects.state).toBe('none');
    expect(res.propagation.state).toBe('not-applicable');
    expect(res.derived.openItems.propagationOwed).toBe(false);
  });

  it('resolves a displacement and a correction through the runtime', async () => {
    await writeFiles({
      ...ragMine(),
      'rulings.jsonl': `${JSON.stringify({ material: 'm001', location: '§1', quote: '시운전은 납기 2주 전에 끝낸다.', issue: '시운전 철회', said: '시운전 얘기는 빼' })}\n`,
    });
    await runtime('displace', path.join(root, 'rulings.jsonl'));
    const res = await status();

    expect(res.verify.status).toBe('not-run');
    expect(res.effects.state).toBe('ok');
    expect(res.effects.displaced).toHaveLength(1);
    expect(res.effects.displaced[0]).toMatchObject({ state: 'in-force', material: 'm001' });
    expect(res.effects.corrections).toEqual([{ target: 'm001', by: 'm003', section: '§2', scope: 'section' }]);
    expect(res.derived.openItems.pendingDisplacements).toBe(0);
    expect(res.derived.openItems.correctionsToCheck).toBe(0);
  });

  it('turns a moved fragment into a pending displacement the human turn counts', async () => {
    await writeFiles({
      ...ragMine(),
      'rulings.jsonl': `${JSON.stringify({ material: 'm001', location: '§1', quote: '시운전은 납기 2주 전에 끝낸다.', issue: '시운전 철회', said: '시운전 얘기는 빼' })}\n`,
    });
    await runtime('displace', path.join(root, 'rulings.jsonl'));
    // Re-convert the material: the displaced fragment's bytes change.
    const file = path.join(root, 'materials/m001/converted.md');
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('시운전은 납기 2주 전에 끝낸다.', '시운전은 납기 3주 전에 끝낸다.'));
    const res = await status();

    expect(res.derived.openItems.pendingDisplacements).toBe(1);
    expect(res.effects.displaced[0].state).toBe('pending');
  });

  it('counts a correction with no single section on a fragments-basis target', async () => {
    await writeFiles({
      ...ragMine(),
      'materials/m003/converted.md': material('m003', { title: '2차', answer_basis: 'fragments', corrects: '[m001 §9]' }, ['정정']),
    });
    const res = await status();

    expect(res.effects.corrections[0]?.scope).toBe('needs-check');
    expect(res.derived.openItems.correctionsToCheck).toBe(1);
  });

  it('agrees with the runtime census on answer basis, coverage modes and the answerable list', async () => {
    await writeFiles(ragMine());
    const res = await status();
    const census = await runtime('census');

    const basis = /answer basis\s+(\d+) fragments · (\d+) truths-only\s+of (\d+) live material\(s\)\s+·\s+coverage\s+(\d+) full · (\d+) selected/.exec(census);
    expect(basis).not.toBeNull();
    expect(Number(basis![1])).toBe(res.derived.counts.fragmentsBasis);
    expect(Number(basis![2])).toBe(res.derived.counts.materials - res.derived.counts.fragmentsBasis);
    expect(Number(basis![3])).toBe(res.derived.counts.materials);
    expect(Number(basis![4])).toBe(res.derived.coverage.full);
    expect(Number(basis![5])).toBe(res.derived.coverage.selected);
    const answerable = /answerable from fragments, no cards: ([m0-9 ]+) —/.exec(census);
    expect(answerable?.[1].trim().split(' ')).toEqual(res.derived.answerableMaterialIds);
    // census lists no `unmapped` line: nothing is owed.
    expect(census).not.toMatch(/→ unmapped:/);
  });

  it("agrees with the runtime status on owed propagation", async () => {
    await writeFiles(ragMine());
    const res = await status();
    const text = await runtime('status');

    expect(text.includes('propagation owed')).toBe(res.derived.openItems.propagationOwed);
  });

  it('refuses runtime reads when a configured location leaves the project', async () => {
    await writeFiles({
      ...ragMine(),
      '.weavedoc/config.yaml': lines('version: 3', 'language: ko', 'paths:', '  materials: ../elsewhere'),
    });

    expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'outside-project' });
    const res = await status();
    expect(res.propagation.state).toBe('unknown');
    expect(res.derived.openItems.propagationOwed).toBeNull();
  });
});

describe('weavedocStatusService — what the runtime would read is checked before it is asked (0.11.0, ping-pong 1)', () => {
  let outside: string;

  beforeEach(async () => {
    outside = await fs.mkdtemp(path.join(os.tmpdir(), 'weavedoc-rag-outside-'));
    await fs.mkdir(path.join(outside, 'm009'), { recursive: true });
    await fs.writeFile(path.join(outside, 'm009', 'converted.md'), material('m009', { answer_basis: 'fragments' }, ['OUTSIDE_SECRET_47']));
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
    await writeFiles({
      ...ragMine(),
      '.weavedoc/config.yaml': lines('version: 3', 'language: ko', 'other:', `  materials: ${rel}`, 'paths:', '  materials: materials'),
    });

    expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'outside-project' });
    const res = await status();
    // This reader still lists paths.materials; the runtime-backed answers stay unknown.
    expect(res.materials.map((m) => m.id)).toContain('m001');
    expect(res.propagation.state).toBe('unknown');
    expect(res.derived.openItems.propagationOwed).toBeNull();
  });

  it('refuses, as config-diverges, a runtime location inside the project that is not the one listed here', async () => {
    await writeFiles({
      ...ragMine(),
      '.weavedoc/config.yaml': lines('version: 3', 'language: ko', 'other:', '  materials: elsewhere', 'paths:', '  materials: materials'),
    });

    expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'config-diverges' });
    expect((await status()).parseErrors?.some((e) => e.source === 'runtime' && e.message.includes('line by line'))).toBe(true);
  });

  it('refuses when a material folder is a link leaving the project, and never returns its text', async () => {
    await writeFiles(ragMine());
    await plant(path.join(outside, 'm009'), path.join(root, 'materials', 'm009'), async () => {
      expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'outside-project' });
      const res = await status();
      expect(JSON.stringify(res)).not.toContain('OUTSIDE_SECRET_47');
      expect(res.effects.state === 'unknown' || res.effects.state === 'none').toBe(true);
      expect(res.propagation.state).toBe('unknown');
    });
  });

  it('reads a state folder that is a link leaving the project as unreadable — unknown, not its contents', async () => {
    await writeFiles(ragMine());
    await fs.rm(path.join(root, '.weavedoc-state'), { recursive: true, force: true });
    await fs.writeFile(
      path.join(outside, 'conflicts.json'),
      JSON.stringify({ version: 1, open: [{ id: 'c001', targets: [], candidates: [{ claim: 'OUTSIDE_SECRET_47', source: 'm001' }], created: '2026-11-08' }] }),
    );
    await plant(outside, path.join(root, '.weavedoc-state'), async () => {
      const res = await status();
      expect(res.machineState.conflictsState).toBe('unknown');
      expect(res.derived.openItems.conflicts).toBeNull();
      expect(JSON.stringify(res)).not.toContain('OUTSIDE_SECRET_47');
      expect(res.parseErrors?.some((e) => e.file === '.weavedoc-state/conflicts.json' && e.message.includes('outside the project'))).toBe(true);
    });
  });

  it('reads an unreadable verify.md as unknown rulings, never as zero pending', async () => {
    await writeFiles(ragMine());
    // A folder where the file belongs: present, and unreadable as a file.
    await fs.mkdir(path.join(root, 'truths', 'verify.md'), { recursive: true });
    const res = await status();

    expect(res.effects.state).toBe('unknown');
    expect(res.derived.openItems.pendingDisplacements).toBeNull();
    expect(res.derived.openItems.correctionsToCheck).toBeNull();
  });

  it('reads a mode line with a comment opening on it the way census does', async () => {
    await writeFiles({
      ...ragMine(),
      'truths/coverage.md': lines('## m003 2차', '- mode: selected <!-- selected for d1', 'no other facts extracted -->', '- §1 → t002'),
    });
    const res = await status();

    expect(res.materials.find((m) => m.id === 'm003')?.coverage?.mode).toBe('selected');
    expect(res.parseErrors?.some((e) => e.code === 'COVERAGE-MODE') ?? false).toBe(false);
    const census = await runtime('census');
    expect(census).toMatch(/coverage\s+0 full · 1 selected/);
  });

  it('lets the first section of a material decide its mode, even an empty one, as census does', async () => {
    await writeFiles({
      ...ragMine(),
      'truths/coverage.md': lines('## m003', '', '## m003', '- mode: selected', '- §1 → t002'),
    });
    const res = await status();

    expect(res.materials.find((m) => m.id === 'm003')?.coverage?.mode).toBe('full');
    expect(res.derived.coverage).toEqual({ full: 1, selected: 0 });
    const census = await runtime('census');
    expect(census).toMatch(/coverage\s+1 full · 0 selected/);
  });
});

describe('weavedocStatusService — nothing outside the project is read, and nothing unread is zero (0.11.0, ping-pong 2)', () => {
  let outside: string;

  beforeEach(async () => {
    outside = await fs.mkdtemp(path.join(os.tmpdir(), 'weavedoc-rag-outside-'));
    await fs.mkdir(path.join(outside, 'm009'), { recursive: true });
    await fs.writeFile(path.join(outside, 'm009', 'converted.md'), material('m009', { answer_basis: 'fragments' }, ['OUTSIDE_SECRET_47']));
  });

  afterEach(async () => {
    // As above: each junction is unlinked inside its case, by its exact path, before anything is removed.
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

  it('never reads a config.yaml behind a link leaving the project — not its values, not its text in an error', async () => {
    await writeFiles(ragMine());
    await fs.rm(path.join(root, '.weavedoc'), { recursive: true, force: true });
    await fs.mkdir(path.join(outside, 'wd'));
    await fs.writeFile(path.join(outside, 'wd', 'config.yaml'), lines('version: 3', 'language: OUTSIDE_SECRET_47', 'api_token: PRIVATE_TOKEN_47: bad'));
    await fs.writeFile(path.join(outside, 'wd', 'VERSION'), lines('0.11.0'));
    await plant(path.join(outside, 'wd'), path.join(root, '.weavedoc'), async () => {
      expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'outside-project' });
      const text = JSON.stringify(await status());
      expect(text).not.toContain('OUTSIDE_SECRET_47');
      expect(text).not.toContain('PRIVATE_TOKEN_47');
      expect(text).toContain('outside the project');
    });
  });

  it('reads a truths folder behind a link as unknown rulings — never zero pending', async () => {
    await writeFiles(ragMine());
    for (const dir of ['truths', 'materials', 'documents']) await fs.rm(path.join(root, dir), { recursive: true, force: true });
    await fs.mkdir(path.join(outside, 'truths'));
    await fs.writeFile(path.join(outside, 'truths', 'verify.md'), lines('# Verify', '', '## Adjudications', '- [displaced] OUTSIDE_SECRET_47'));
    await plant(path.join(outside, 'truths'), path.join(root, 'truths'), async () => {
      const res = await status();
      expect(res.effects.state).toBe('unknown');
      expect(res.derived.openItems.pendingDisplacements).toBeNull();
      expect(res.derived.openItems.correctionsToCheck).toBeNull();
      expect(JSON.stringify(res)).not.toContain('OUTSIDE_SECRET_47');
    });
  });

  // A mine whose only fragments material is the linked one: nothing listed here would make the
  // runtime worth asking, so the link alone decides (ping-pong 3).
  const linkedOnly = (): Record<string, string> => {
    const files = ragMine();
    for (const rel of Object.keys(files)) if (/^materials\/m00[13]\//.test(rel)) delete files[rel];
    return files;
  };

  it('names a material folder that is a link leaving the project, and reads rulings and propagation as unknown', async () => {
    await writeFiles(linkedOnly());
    await plant(path.join(outside, 'm009'), path.join(root, 'materials', 'm009'), async () => {
      expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'outside-project' });
      const res = await status();
      expect(res.effects.state).toBe('unknown');
      expect(res.propagation.state).toBe('unknown');
      expect(res.derived.openItems.propagationOwed).toBeNull();
      expect(res.parseErrors?.some((e) => e.file === 'materials/m009' && e.message.includes('is a link'))).toBe(true);
      expect(JSON.stringify(res)).not.toContain('OUTSIDE_SECRET_47');
    });
  });

  it('asks the runtime when a material folder links inside the project — it follows the link', async () => {
    await writeFiles({
      ...linkedOnly(),
      'elsewhere-inside/m010/converted.md': material('m010', { answer_basis: 'fragments' }, ['# 메모', '', '잔금은 회의 뒤 정한다.']),
    });
    await plant(path.join(root, 'elsewhere-inside', 'm010'), path.join(root, 'materials', 'm010'), async () => {
      expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: true });
      const res = await status();
      // Not listed here, but the runtime counts it: a fragments material and no record owe propagation.
      expect(res.materials.map((m) => m.id)).not.toContain('m010');
      expect(res.propagation.state).toBe('ok');
      expect(res.propagation.owed).toBe(true);
      expect(res.parseErrors?.some((e) => e.file === 'materials/m010' && e.message.includes('is a link'))).toBe(true);
    });
  });

  it('reads a correction on a linked material as unknown — its basis is not known here (ping-pong 4)', async () => {
    const files = linkedOnly();
    files['materials/m002/converted.md'] = files['materials/m002/converted.md'].replace('summary: s', 'summary: s\ncorrects: [m010 §99]');
    await writeFiles({
      ...files,
      'elsewhere-inside/m010/converted.md': material('m010', { answer_basis: 'fragments' }, ['# 1 Existing', '', '잔금은 회의 뒤 정한다.']),
    });
    await plant(path.join(root, 'elsewhere-inside', 'm010'), path.join(root, 'materials', 'm010'), async () => {
      const res = await status();
      // The runtime resolves the correction (needs-check on m010); this reader never listed m010.
      expect(res.effects.state).toBe('ok');
      expect(res.effects.corrections.some((c) => c.target === 'm010' && c.scope === 'needs-check')).toBe(true);
      expect(res.derived.openItems.correctionsToCheck).toBeNull();
    });
  });

  it("never reads a ledger the mine's schema names outside its folder — the runtime refuses the name (0.11.0 tag)", async () => {
    const bundle = await newestBundledVersionDir('weavedoc');
    const schema = await fs.readFile(path.join(bundle!, '.weavedoc', 'schema'), 'utf8');
    expect(schema).toMatch(/^verify\.ledger\.file: verify-ledger\.tsv$/m);
    await fs.writeFile(path.join(outside, 'outside.tsv'), 't001\tOUTSIDE_SECRET_47\tfailed\n');
    const rel = path.relative(path.join(root, 'truths'), path.join(outside, 'outside.tsv')).replace(/\\/g, '/');
    await writeFiles({ ...ragMine(), '.weavedoc/schema': schema.replace(/^verify\.ledger\.file: .*$/m, `verify.ledger.file: ${rel}`) });
    // A name that is not one file name is refused by the runtime's own gate before it opens anything.
    const answer = await searchWeavedoc(root, '잔금');
    expect(answer).toMatchObject({ ok: false, reason: 'failed' });
    expect(!answer.ok && answer.message).toContain('is not one file name');
    // A material's fragments pass the same gate: refused alike, not answered from a mine the CLI refuses.
    const detail = await readWeavedocMaterialFragments(root, 'm003');
    expect(detail).toMatchObject({ ok: false, reason: 'failed' });
    expect(!detail.ok && detail.message).toContain('is not one file name');
    expect(JSON.stringify(await status())).not.toContain('OUTSIDE_SECRET_47');
  });

  it('reads a materials folder behind a link as unknown rulings and unknown propagation', async () => {
    await writeFiles(ragMine());
    await fs.rm(path.join(root, 'materials'), { recursive: true, force: true });
    await plant(outside, path.join(root, 'materials'), async () => {
      const res = await status();
      expect(res.effects.state).toBe('unknown');
      expect(res.propagation.state).toBe('unknown');
      expect(res.derived.openItems.propagationOwed).toBeNull();
      expect(JSON.stringify(res)).not.toContain('OUTSIDE_SECRET_47');
    });
  });

  it.each([
    // A comment closing on a later line leaves the rest of that line live.
    ['the text after a closing -->', ['## m003 2차', '<!-- why', '--> - mode: selected', '- §1 → t002'], 'selected', { full: 0, selected: 1 }],
    // A comment inside a word is blanked, not cut out: `mo` + `de` is no `mode`.
    ['a comment inside the key', ['## m003 2차', '- mo<!-- why -->de: selected', '- §1 → t002'], 'full', { full: 1, selected: 0 }],
    // A blank standing where a comment was is no heading separator.
    ['a comment as the heading separator', ['##<!-- why --> m003', '- mode: selected', '- §1 → t002'], undefined, { full: 0, selected: 0 }],
  ] as const)('reads coverage with %s the way census does', async (_case, coverage, mode, counts) => {
    await writeFiles({ ...ragMine(), 'truths/coverage.md': lines(...coverage) });
    const res = await status();

    expect(res.materials.find((m) => m.id === 'm003')?.coverage?.mode).toBe(mode);
    expect(res.derived.coverage).toEqual(counts);
    expect(res.parseErrors?.some((e) => e.code === 'COVERAGE-MODE') ?? false).toBe(false);
    const census = await runtime('census');
    expect(census).toMatch(new RegExp(`coverage\\s+${counts.full} full · ${counts.selected} selected`));
  });

  // Off Windows a `\` is an ordinary character of a name (the tagged runtime's `fwd` rewrites it on
  // Windows only), so this runs only off Windows (the integration image checks it on Linux too).
  it.runIf(process.platform !== 'win32')('never opens a name holding a backslash, and reads a backslash location as written', async () => {
    await writeFiles(ragMine());
    // A name that once read as a path out of the mine (`x\..\..\..\elsewhere\m009`): the tagged runtime
    // takes no such entry as a material (isOneName), and this dashboard names it instead of listing it.
    await fs.mkdir(path.join(root, 'materials', 'x'));
    const name = `x\\..\\..\\..\\${path.basename(outside)}\\m009`;
    await fs.writeFile(path.join(root, 'materials', name), '');
    const res = await status();
    expect(res.parseErrors?.some((e) => e.code === 'ENTRY-NAME' && e.file === `materials/${name}`)).toBe(true);
    expect(JSON.stringify(res)).not.toContain('OUTSIDE_SECRET_47');
    // The packet echoes the query, so only what it found is checked.
    const found = await searchWeavedoc(root, 'OUTSIDE_SECRET_47');
    expect(found.ok && found.noneFound).toBe(true);
    expect(found.ok && JSON.stringify([found.truths, found.fragments, found.conflicts])).not.toContain('OUTSIDE_SECRET_47');
    await fs.rm(path.join(root, 'materials', name));

    // An absolute location written with a `\` is another folder.
    const absolute = `/${root.slice(1).replace('/', '\\')}/materials`;
    await writeFiles({ '.weavedoc/config.yaml': lines('version: 3', 'language: ko', 'other:', `  materials: ${absolute}`, 'paths:', '  materials: materials') });
    expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'outside-project' });
  });
});

describe('weavedocRuntimeReader — search and fragments (0.11.0)', () => {
  it('maps the search packet: cards and fragments apart, each fragment with its effect', async () => {
    await writeFiles(ragMine());
    const answer = await searchWeavedoc(root, '잔금');

    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.lanes).toEqual({ lexical: 'ran', semantic: 'off' });
    expect(answer.truths.map((t) => t.id)).toContain('t002');
    const corrected = answer.fragments.find((f) => f.material.id === 'm001');
    expect(corrected?.effect.mayAnswer).toBe(false);
    expect(corrected?.effect.correctedBy).toEqual(['m003']);
    const current = answer.fragments.find((f) => f.material.id === 'm003');
    expect(current?.effect.mayAnswer).toBe(true);
    expect(current?.cards).toEqual(['t002']);
    expect(current?.material.answerBasis).toBe('fragments');
  });

  it('never runs the embedding command a project names', async () => {
    // A command that would leave a mark if it ran.
    const mark = path.join(root, 'embed-ran.txt');
    await writeFiles({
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

  // A verify.md that exists but holds no `## Adjudications` section: the tagged runtime reads its
  // rulings as not read whole (ISSUE-12), so no fragment answers until it is.
  const noSection = lines('---', 'status: not-run', 'round: 0', 'verified_at:', '---', '', '# Verify', '', '## Verified units');

  it('says the rulings are unknown, and no fragment answers, when verify.md cannot be read whole (0.11.0 tag)', async () => {
    await writeFiles({ ...ragMine(), 'truths/verify.md': noSection });
    const answer = await searchWeavedoc(root, '잔금');
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.effects.known).toBe(false);
    expect(answer.fragments.length).toBeGreaterThan(0);
    expect(answer.fragments.every((f) => !f.effect.mayAnswer)).toBe(true);
    expect(answer.fragments[0].effect.labels).toContain('rulings unreadable — current effect unknown');

    const material = await readWeavedocMaterialFragments(root, 'm003');
    expect(material.ok && material.effectsKnown).toBe(false);
    // The dashboard asks the runtime for a fragments mine holding a verify.md — no ruling line and no
    // correction needed — and reads the same unknown.
    const m003 = path.join(root, 'materials', 'm003', 'converted.md');
    await fs.writeFile(m003, (await fs.readFile(m003, 'utf8')).replace('corrects: [m001 §2]\n', ''));
    const res = await status();
    expect(res.materials.some((m) => (m.corrects?.length ?? 0) > 0)).toBe(false);
    expect(res.effects.state).toBe('unknown');
    expect(res.derived.openItems.pendingDisplacements).toBeNull();
  });

  it('refuses a search over a conflict ledger the runtime cannot read, as conflicts-unreadable (0.11.0 tag)', async () => {
    await writeFiles({ ...ragMine(), '.weavedoc-state/conflicts.json': '{ "version": 1, "open": [{ "id": "c001", "note_typo": 1 }] }\n' });
    const answer = await searchWeavedoc(root, '잔금');
    expect(answer).toMatchObject({ ok: false, reason: 'conflicts-unreadable' });
  });

  it('lists the other side of a [record] ruling, by the ruling, not by its rank (0.11.0 tag)', async () => {
    const verify = lines('---', 'status: not-run', 'round: 0', 'verified_at:', '---', '', '# Verify', '', '## Adjudications', '- [record] t001 ↔ t002 — 기간과 잔금은 함께 둔다');
    await writeFiles({ ...ragMine(), 'truths/verify.md': verify });
    const answer = await searchWeavedoc(root, '체결일로부터');
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const other = answer.truths.find((t) => t.id === 't002');
    expect(other).toMatchObject({ linked: true, recordWith: 't001' });
    expect(answer.truths.find((t) => t.id === 't001')?.recordWith).toBeNull();
  });

  it('refuses an empty query and a malformed material id without asking the runtime', async () => {
    expect(await searchWeavedoc(root, '  --  ')).toEqual({ ok: false, reason: 'invalid-request' });
    expect(await readWeavedocMaterialFragments(root, '../m001')).toEqual({ ok: false, reason: 'invalid-request' });
  });

  it('refuses a query holding a NUL instead of throwing on the process argument', async () => {
    await writeFiles(ragMine());
    expect(await searchWeavedoc(root, 'a\u0000b')).toEqual({ ok: false, reason: 'invalid-request' });
    expect(await searchWeavedoc(root, '\u0000')).toEqual({ ok: false, reason: 'invalid-request' });
  });

  it("cuts one material's fragments now, with their effect and the cards they hold", async () => {
    await writeFiles(ragMine());
    const answer = await readWeavedocMaterialFragments(root, 'm001');

    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.fragments.map((f) => f.kind)).toEqual(['text', 'table-row', 'table-row']);
    expect(answer.fragments[0].effect.mayAnswer).toBe(true);
    expect(answer.fragments[1].effect.correctedBy).toEqual(['m003']);
    expect(answer.fragments[1].tableHeader).toContain('| 항목 | 금액 |');
    expect(answer.corrections).toEqual([{ by: 'm003', section: '§2', scope: 'section' }]);

    const truthOnly = await readWeavedocMaterialFragments(root, 'm002');
    expect(truthOnly.ok && truthOnly.fragments[0].effect.labels).toContain('truth-only material');
    expect(truthOnly.ok && truthOnly.fragments[0].cards).toEqual(['t001']);
  });

  it('answers a missing material as a failure with the runtime reason', async () => {
    await writeFiles(ragMine());
    const answer = await readWeavedocMaterialFragments(root, 'm099');

    expect(answer).toMatchObject({ ok: false, reason: 'failed' });
  });
});
