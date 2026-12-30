/**
 * Story 45.1: Tests for weavedocStatusService — the WeaveDoc implementation of
 * MethodologyStatusProvider. Real-fs mkdtemp fixtures (a twelve-artifact parser
 * makes fs mocks brittle and opaque): each test writes only the files its case
 * needs into a temp mine root, so the absent-artifact paths are exercised too.
 *
 * Covers the schema-4 version gate, frontmatter-only card parsing with the
 * runtime's judgment attached, the fail-closed machine state, BOTH ledgers'
 * structural filters (including the intake lane's two cross-column binding
 * clauses), the material digest normalisation, the changelog confirmation
 * boundary, the Human queue ownership split, and the registration seam +
 * dispatch envelope. The no-throw invariant is asserted implicitly: every case
 * awaits getStatus. The card judgments come from the REAL bundled runtime
 * (`list --json`), as in production.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { createHash } from 'crypto';
import type { WeavedocStatus } from '@hammoc/shared';
import { weavedocStatusService } from '../weavedocStatusService.js';
import {
  buildMethodologyStatus,
  getMethodologyStatusProvider,
} from '../methodologyStatusProvider.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'weavedoc-status-'));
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

const status = (): Promise<WeavedocStatus> => weavedocStatusService.getStatus(root);

const codes = (res: WeavedocStatus): string[] =>
  (res.parseErrors ?? []).map((e) => e.code).filter((c): c is string => c !== undefined);

const messages = (res: WeavedocStatus): string => (res.parseErrors ?? []).map((e) => e.message).join('\n');

/** sha256 over exactly the bytes given. */
const digestOf = (content: string): string =>
  createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');

/**
 * The contract's MATERIAL digest, constructed BY HAND rather than by calling the
 * implementation — an expected value derived from the code under test proves
 * nothing. Exactly one line is dropped: the frontmatter `status:`. A body line
 * spelling `status:` is content and stays hashed, which is what makes case (d)
 * a real test rather than a second way of writing case (c).
 */
const materialDigestOf = (lines: string[]): string => {
  const src = [...lines];
  if (src[src.length - 1] === '') src.pop();
  const out: string[] = [];
  let inFrontmatter = false;
  src.forEach((line, i) => {
    if (i === 0 && line === '---') {
      inFrontmatter = true;
      out.push(line);
      return;
    }
    if (inFrontmatter && line === '---') {
      inFrontmatter = false;
      out.push(line);
      return;
    }
    if (inFrontmatter && /^status[ \t]*:/.test(line)) return;
    out.push(line);
  });
  return digestOf(out.length ? `${out.join('\n')}\n` : '');
};

const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);

function configYaml(version: unknown = 4, extra: string[] = []): string {
  return [
    `version: ${version}`,
    'language: ko',
    'paths:',
    '  inbox: inbox',
    '  materials: materials',
    '  truths: truths',
    '  documents: documents',
    ...extra,
    '',
  ].join('\n');
}

function projectMd(version: unknown = 4): string {
  return [
    '---',
    `version: ${version}`,
    'language: ko',
    'roles: [근거, 참고]',
    'required_tags: [범위, 일정]',
    '---',
    '',
    'fixture mine',
    '',
  ].join('\n');
}

/**
 * A schema-4 truth card: flat `key: value` frontmatter and nothing else — its
 * quote lives in `truths/evidence/`, which these hand-written cards do not
 * carry, so the runtime judges them not eligible (their grounding is broken).
 */
const card = (fields: Record<string, string>): string =>
  ['---', ...Object.entries(fields).map(([k, v]) => `${k}: ${v}`), '---', ''].join('\n');

/** The re-judgment ledger a schema-4 mine carries; without it the runtime refuses to judge (currency-unreadable). */
const CURRENCY = { '.weavedoc-state/currency-review.json': JSON.stringify({ version: 1, pending: [] }) };

/** The rest of a sound mine's machine state — the runtime judges nothing over an unreadable conflict ledger. */
const SOUND_STATE = {
  '.weavedoc-state/conflicts.json': JSON.stringify({ version: 1, open: [] }),
  '.weavedoc-state/id-sequences.json': JSON.stringify({ truth: 1, material: 5, conflict: 0 }),
};

const materialLines = (fields: Record<string, string>, body: string[] = ['converted body']): string[] => [
  '---',
  ...Object.entries(fields).map(([k, v]) => `${k}: ${v}`),
  '---',
  ...body,
  '',
];

const tsv = (header: string, rows: string[][]): string =>
  `# ${header}\n${rows.map((r) => r.join('\t')).join('\n')}\n`;

/** The minimum a v4 mine needs before the gate lets any content be parsed, plus the ledger the runtime's judgment reads. */
const v4Base = (): Record<string, string> => ({
  '.weavedoc/config.yaml': configYaml(4),
  'project.md': projectMd(4),
  ...CURRENCY,
});

// ---------------------------------------------------------------------------------------------
// Task 7.2 — the happy v4 mine
// ---------------------------------------------------------------------------------------------

describe('weavedocStatusService — a clean v4 mine (Task 7.2)', () => {
  let res: WeavedocStatus;

  beforeEach(async () => {
    const t001 = card({ id: 't001', claim: '계약서 전문', source: 'm001', tags: '[범위, 일정]', full_text: 'true' });
    const t002 = card({ id: 't002', claim: '대금은 3회 분할', source: 'm001', tags: '[대금]', provenance: 'adopted' });
    const t003 = card({
      id: 't003',
      claim: '총액은 3천만원',
      source: 'm002',
      tags: '[대금]',
      provenance: 'derived',
      derived_from: '[t002]',
      assumptions: '[]',
    });
    const m002Lines = materialLines({
      id: 'm002',
      title: '킥오프 회의록',
      origin: 'conversation',
      role: '참고',
      topics: '[일정]',
      format: 'md',
      source_path: '2026-08-10 세션',
      added: '2026-08-10',
      status: 'converted',
      summary: '회의 요약',
    });

    await writeFiles({
      ...v4Base(),
      'truths/t001.md': t001,
      'truths/t002.md': t002,
      'truths/t003.md': t003,
      // Card rows are the runtime's to judge (the V axis) — Hammoc reads none of them.
      'truths/verify-ledger.tsv': tsv('machine-owned verification sidecar', [
        ['t001', HEX_A, 'verified', '2', 'full', '2026-08-14'],
        ['t003', '-', 'legacy-unbound', '-', 'v1-truths-ledger', '2026-08-14'],
      ]),
      'truths/changelog.md': [
        '# 변경 로그',
        '',
        '## 2026-07-20 map',
        '- added: t000 [stated] 초기 카드',
        '- confirmed: 2026-07-20 (blanket)',
        '',
        '## 2026-08-01 map',
        '- added: t001 [stated] 계약서 전문',
        '- edited: t002 (재접지)',
        '',
      ].join('\n'),
      'truths/verify.md': [
        '---',
        'status: escalated',
        'round: 2',
        'consecutive_passes: 0',
        'verified_at: 2026-08-14',
        '---',
        '',
        '## Verified units',
        '- m001 · t001 — R2 2026-08-14 · passes 2/2 · verified',
        '',
        '## Human queue',
        '### round 2',
        '- [open] [user-only] 은지 자퇴 시점 — 자료에 없음 — 연표가 어긋난다',
        '- [ruled] [재정 2026-08-14 "그대로 두자"] 표기 통일 건',
        '',
        '## Adjudications',
        '- do-not-raise: 표기 통일',
        '',
      ].join('\n'),
      'materials/m001/converted.md': materialLines({
        id: 'm001',
        title: '계약서 초안',
        origin: 'file',
        role: '근거',
        topics: '[범위, 대금]',
        format: 'pdf',
        source_path: 'inbox/계약서.pdf',
        added: '2026-08-01',
        status: 'converted',
        summary: '계약 초안',
      }).join('\n'),
      'materials/m002/converted.md': m002Lines.join('\n'),
      'materials/intake-ledger.tsv': tsv('machine-owned intake ledger', [
        ['m002', HEX_A, 'declared', '1', materialDigestOf(m002Lines), '소유자가 전달', '2026-08-14'],
        ['m001', '-', 'legacy-unbound', '-', '-', 'pre-intake-ledger', '2026-08-14'],
      ]),
      '.weavedoc-state/conflicts.json': JSON.stringify({
        version: 1,
        open: [
          {
            id: 'c001',
            targets: [],
            candidates: [
              { claim: '총액 3천만원', source: 'm001', location: '§3' },
              { claim: '총액 3천5백만원', source: 'm002' },
            ],
            created: '2026-08-12',
          },
        ],
      }),
      '.weavedoc-state/id-sequences.json': JSON.stringify({ truth: 3, material: 2, conflict: 1 }),
      'catalog.md': [
        '| id | title | role | origin | status |',
        '| --- | --- | --- | --- | --- |',
        '| m001 | 계약서 초안 | 근거 | file | converted |',
        '| m002 | 킥오프 회의록 | 참고 | conversation | converted |',
        '',
      ].join('\n'),
      'questions.md': [
        '# 열린 질문',
        '- [open] 납기일 — 자료에 없음 — 일정 확정 불가',
        '- [answered] 담당자 (사용자: "내가 맡는다")',
        '',
      ].join('\n'),
      'gaps.md': [
        '# Open',
        '',
        '- [reference] t002 — 지급 주체가 정의되지 않음 — 참조 무정의',
        '- [symmetry] 멤버 키 — 1명 누락 — conf: low',
        '',
        '# Accepted',
        '',
        '- [declared] §7 — 구상 미완이라 정상 — scope: 일정 — recheck: 자료 유입 시',
        '',
      ].join('\n'),
      'documents/contract-memo/plan.md': [
        '---',
        'doc_id: contract-memo',
        'doc_type: 메모',
        'tone: 담백하게',
        'status: stale',
        'cited_truths: [t001, t002]',
        'required_truths: [t003]',
        'scope_tags: [범위, 대금]',
        '---',
        '',
        '# 개요',
        '',
      ].join('\n'),
      'documents/contract-memo/final.md': '# 최종본\n',
    });

    res = await status();
  });

  it('passes the version gate and resolves config paths', () => {
    expect(res.mineVersion).toEqual({ state: 'supported', projectVersion: 4, configVersion: 4 });
    expect(res.config).toEqual({
      language: 'ko',
      paths: { inbox: 'inbox', materials: 'materials', truths: 'truths', documents: 'documents' },
    });
    expect(res.project).toEqual({ exists: true, roles: ['근거', '참고'], requiredTags: ['범위', '일정'] });
  });

  it('reports no parse errors at all on a clean mine', () => {
    expect(res.parseErrors).toBeUndefined();
  });

  it('parses frontmatter-only cards', () => {
    expect(res.truths.map((t) => t.id)).toEqual(['t001', 't002', 't003']);
    const t001 = res.truths[0];
    expect(t001.claim).toBe('계약서 전문');
    expect(t001.source).toBe('m001');
    expect(t001.tags).toEqual(['범위', '일정']);
    expect(t001.provenance).toBe('stated');
    // The quote and its place live in the evidence file — never read off the card.
    expect(Object.keys(t001)).not.toContain('body');
    expect(Object.keys(t001)).not.toContain('location');
    expect(res.truths[2].derivedFrom).toEqual(['t002']);
    // An EMPTY assumptions list is a positive declaration and must survive as one.
    expect(res.truths[2].assumptions).toEqual([]);
  });

  it('reads full text only as the card declares it (full_text: true)', () => {
    expect(res.truths.map((t) => t.fullText)).toEqual([true, false, false]);
    expect(res.derived.counts.fullText).toBe(1);
  });

  it("attaches the runtime's judgment to every card and derives none itself", () => {
    expect(res.currentTruths?.state).toBe('ok');
    const summary = res.currentTruths!.summary!;
    expect(summary.total).toBe(3);
    expect(Object.values(summary.counts).reduce((a, b) => a + b, 0)).toBe(summary.total);
    // Hand-written cards carry no evidence file: grounding is broken, so none may be used —
    // whatever the verify ledger says about them.
    for (const truth of res.truths) {
      expect(truth.judgment).toMatchObject({ category: 'blocked', eligible: false });
      expect(truth.judgment!.axes.S).toBe('broken');
    }
    expect(summary.counts.blocked).toBe(3);
    expect(res.derived.verification).toEqual({
      materials: { verified: 0, stale: 0, failed: 0, 'legacy-unbound': 0, unrecorded: 2 },
    });
  });

  it('reads BOTH intake rows as valid — the note column is not a date', () => {
    const byId = Object.fromEntries(res.materials.map((m) => [m.id, m.intake]));
    expect(byId).toEqual({ m001: 'legacy-unbound', m002: 'declared' });
    expect(res.derived.intake).toEqual({
      declared: 1,
      anchored: 0,
      'no-source': 0,
      'legacy-unbound': 1,
      undeclared: 0,
    });
  });

  it('holds the open conflict with its undecided targets', () => {
    expect(res.machineState.conflictsState).toBe('ok');
    expect(res.machineState.idSequencesPresent).toBe(true);
    expect(res.machineState.conflicts).toHaveLength(1);
    expect(res.machineState.conflicts[0].id).toBe('c001');
    expect(res.machineState.conflicts[0].targets).toEqual([]);
    expect(res.machineState.conflicts[0].candidates).toHaveLength(2);
    // Undecided targets are why the lens also walks the material axis.
    expect(res.derived.conflictInvolvedTruthIds).toEqual(['t001', 't002', 't003']);
  });

  it('bounds the unconfirmed delta at the last dated confirmation', () => {
    expect(res.changelog.lastConfirmed).toBe('2026-07-20');
    expect(res.changelog.unconfirmedBlocks).toEqual([
      {
        date: '2026-08-01',
        heading: '2026-08-01 map',
        added: 1,
        edited: 1,
        removed: 0,
        superseded: 0,
        // The counted bullets ride along verbatim — same matches as the
        // counters, so the list length always equals the counters' sum.
        entries: [
          { kind: 'added', text: 't001 [stated] 계약서 전문' },
          { kind: 'edited', text: 't002 (재접지)' },
        ],
      },
    ]);
  });

  it('splits the Human queue by ownership and ignores ruled entries', () => {
    expect(res.verify.status).toBe('escalated');
    expect(res.verify.round).toBe(2);
    expect(res.verify.consecutivePasses).toBe(0);
    expect(res.verify.humanQueue).toHaveLength(2);
    expect(res.verify.humanQueue[0]).toMatchObject({
      state: 'open',
      ownership: 'user-only',
      untagged: false,
    });
    expect(res.verify.humanQueue[1]).toMatchObject({ state: 'ruled', untagged: false });
    expect(res.derived.openItems.humanQueueOpen).toEqual({
      userOnly: 1,
      recommended: 0,
      machine: 0,
      untagged: 0,
    });
  });

  it('rolls up the open items the human owes', () => {
    expect(res.derived.openItems.conflicts).toBe(1);
    expect(res.derived.openItems.questions).toBe(1);
    expect(res.derived.openItems.gaps).toBe(1);
    expect(res.derived.openItems.gapsLowConf).toBe(1);
    expect(res.derived.openItems.gapsMalformed).toBe(0);
    expect(res.derived.openItems.unconfirmedDeltaBlocks).toBe(1);
    expect(res.derived.openItems.staleDocuments).toBe(1);
  });

  it('reads the document output mode off disk', () => {
    expect(res.documents).toEqual([
      {
        docId: 'contract-memo',
        docType: '메모',
        status: 'stale',
        citedTruths: ['t001', 't002'],
        requiredTruths: ['t003'],
        scopeTags: ['범위', '대금'],
        outputMode: 'single',
        planPath: 'documents/contract-memo/plan.md',
      },
    ]);
  });

  it('counts what census counts, and the buckets partition their populations', () => {
    expect(res.derived.counts).toEqual({
      truths: 3,
      tags: 3,
      materials: 2,
      documents: 1,
      fullText: 1,
    });
    expect(res.derived.provenance).toEqual({ stated: 1, adopted: 1, derived: 1 });
    const intakeTotal = Object.values(res.derived.intake).reduce((a, b) => a + b, 0);
    expect(intakeTotal).toBe(res.derived.counts.materials);
    expect(res.catalog.rows.map((r) => r.id)).toEqual(['m001', 'm002']);
    expect(res.derived.truthsBySource).toEqual([
      { materialId: 'm001', count: 2 },
      { materialId: 'm002', count: 1 },
    ]);
    // Every live material is a truth's source here, so map is owed nothing — the runtime's own count.
    expect(res.currentTruths?.summary?.materials).toMatchObject({ live: 2, unmapped: 0, unmappedIds: [] });
    expect(res.derived.unminedMaterialIds).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Task 7.2 — the map-offer gate: which live materials no truth has touched
// ---------------------------------------------------------------------------------------------

describe('weavedocStatusService — unmined materials', () => {
  const mat = (id: string, status = 'converted'): string =>
    materialLines({
      id,
      title: id,
      origin: 'file',
      role: '근거',
      topics: '[범위]',
      format: 'md',
      source_path: `inbox/${id}`,
      added: '2026-08-01',
      status,
      summary: id,
    }).join('\n');

  it("takes the runtime's material debt: live materials no card cites and no record names", async () => {
    // m001 is a card's source; m002 and m003 are untouched; m004 is retracted.
    await writeFiles({
      ...v4Base(),
      ...SOUND_STATE,
      'truths/t001.md': card({ id: 't001', claim: 'from m001', source: 'm001', tags: '[a]' }),
      'materials/m001/converted.md': mat('m001'),
      'materials/m002/converted.md': mat('m002'),
      'materials/m003/converted.md': mat('m003'),
      'materials/m004/converted.md': mat('m004', 'retracted'),
    });

    const res = await status();

    expect(res.currentTruths?.summary?.materials?.unmappedIds).toEqual(['m002', 'm003']);
    expect(res.derived.unminedMaterialIds).toEqual(['m002', 'm003']);
    expect(res.derived.truthsBySource).toEqual([{ materialId: 'm001', count: 1 }]);
  });

  it("counts a collected material as unmapped, as the runtime's mapping state does", async () => {
    await writeFiles({
      ...v4Base(),
      ...SOUND_STATE,
      'materials/m001/converted.md': mat('m001', 'collected'),
      'materials/m002/converted.md': mat('m002'),
    });

    const res = await status();

    expect(res.currentTruths?.state).toBe('ok');
    expect(res.derived.unminedMaterialIds).toEqual(['m001', 'm002']);
    expect(res.derived.counts.materials).toBe(2);
  });

  it('falls back to the same rule when the runtime could not judge — never to zero', async () => {
    const files = {
      ...v4Base(),
      ...SOUND_STATE,
      'truths/t001.md': card({ id: 't001', claim: 'from m001', source: 'm001', tags: '[a]' }),
      'truths/coverage.md': '## m002\n- skipped: 전체 — 사실 없음\n',
      'materials/m001/converted.md': mat('m001'),
      'materials/m002/converted.md': mat('m002'),
      'materials/m003/converted.md': mat('m003'),
    };
    delete (files as Record<string, string>)['.weavedoc-state/currency-review.json'];
    await writeFiles(files);

    const res = await status();

    expect(res.currentTruths).toMatchObject({ state: 'unknown', reason: 'currency-unreadable' });
    expect(res.derived.unminedMaterialIds).toEqual(['m003']);
  });

  it('reads coverage.md as the done ledger — a zero-card material with a record or exemption is not unmined', async () => {
    // Real mine (field report): census read 74/74 + 10 exempt while the offer said 5
    // materials were unmined — each had closed with zero cards (re-grounded
    // elsewhere / value rejected / exempt). m001 holds a record, m002 is exempt,
    // m003 has only a bare heading (census: not a record), m004's section is a
    // fenced example, m005 is absent.
    await writeFiles({
      ...v4Base(),
      'truths/coverage.md': [
        '# Coverage',
        '',
        '## m1',
        '- skipped: 전체 — 카드가 m009로 재접지됨',
        '',
        '## m003',
        '<!-- nothing yet -->',
        '',
        '```',
        '## m004',
        '- §1 → t001',
        '```',
        '',
        '## legacy',
        '- m002 — 면제 (m005 mention in prose is ignored) — ruled: 2026-08-01 "면제"',
      ].join('\n'),
      'materials/m001/converted.md': mat('m001'),
      'materials/m002/converted.md': mat('m002'),
      'materials/m003/converted.md': mat('m003'),
      'materials/m004/converted.md': mat('m004'),
      'materials/m005/converted.md': mat('m005'),
      ...SOUND_STATE,
    });

    const res = await status();

    // The runtime's coverage reading and this one agree (the material records shown per row).
    expect(res.currentTruths?.summary?.materials?.unmappedIds).toEqual(['m003', 'm004', 'm005']);
    expect(res.derived.unminedMaterialIds).toEqual(['m003', 'm004', 'm005']);
  });
});

// ---------------------------------------------------------------------------------------------
// Task 7.3 — the version gate
// ---------------------------------------------------------------------------------------------

describe('weavedocStatusService — version gate (Task 7.3)', () => {
  /** A card on disk that a refusing gate must NOT read. */
  const withContent = (projectVersion: unknown, configVersion: unknown) => ({
    '.weavedoc/config.yaml': configYaml(configVersion),
    'project.md': projectMd(projectVersion),
    'truths/t001.md': card({ id: 't001', claim: 'x', source: 'm001', tags: '[a]' }),
    'materials/m001/converted.md': materialLines({ id: 'm001', status: 'converted' }).join('\n'),
    ...CURRENCY,
  });

  it('(a0) refuses a v3 mine toward the runtime\'s own migrate v4 — and asks the runtime nothing', async () => {
    await writeFiles(withContent(3, 3));
    const res = await status();
    expect(res.mineVersion).toEqual({
      state: 'migration-required',
      projectVersion: 3,
      configVersion: 3,
      code: 'VER-V3-MIGRATE',
    });
    expect(res.truths).toEqual([]);
    expect(res.materials).toEqual([]);
    // Not asked: no judgment at all, rather than a zero count.
    expect(res.currentTruths).toBeUndefined();
    expect(res.propagation?.state).toBe('not-applicable');
    expect(codes(res)).toEqual(['VER-V3-MIGRATE']);
    expect(messages(res)).toContain('migrate v4 --check');
    expect(await weavedocStatusService.runtimeAccess(root)).toEqual({ ok: false, reason: 'not-supported' });
  });

  it('(a) refuses a v2 mine and parses none of its contents', async () => {
    await writeFiles(withContent(2, 2));
    const res = await status();
    expect(res.mineVersion).toEqual({
      state: 'migration-required',
      projectVersion: 2,
      configVersion: 2,
      code: 'VER-V2-UPGRADE',
    });
    expect(res.truths).toEqual([]);
    expect(res.materials).toEqual([]);
    expect(res.machineState.conflictsState).toBe('unknown');
    expect(codes(res)).toContain('VER-V2-UPGRADE');
  });

  it('(b) points a v1 mine at the bridge runtime', async () => {
    await writeFiles(withContent(1, 1));
    const res = await status();
    expect(res.mineVersion.state).toBe('migration-required');
    expect(res.mineVersion.code).toBe('VER-V1-BRIDGE');
    expect(messages(res)).toContain('v0.5.21');
    expect(messages(res)).toContain('v0.6.14');
    expect(messages(res)).toContain("then this runtime's 'migrate v4'");
  });

  it('(b2) a version: 0 mine is below the numeric floor — v1 bridge, never v4 judgment', async () => {
    // BELOW-FLOOR IS NUMERIC (upstream versionGate, hardened in 0.6.20): an
    // enumerated pv===1/pv===2 ladder let version: 0 fall through both rungs
    // into full v3 parsing — the false-green the gate exists to prevent.
    await writeFiles(withContent(0, 0));
    const res = await status();
    expect(res.mineVersion.state).toBe('migration-required');
    expect(res.mineVersion.code).toBe('VER-V1-BRIDGE');
    expect(res.truths).toEqual([]);
    expect(res.materials).toEqual([]);
    expect(codes(res)).toContain('VER-V1-BRIDGE');
  });

  it('(c) reports a disagreement before any migration path', async () => {
    await writeFiles(withContent(3, 2));
    const res = await status();
    expect(res.mineVersion).toEqual({
      state: 'unsupported',
      projectVersion: 3,
      configVersion: 2,
      code: 'VER-DISAGREE',
    });
  });

  it('(d) refuses a schema newer than this parser reads', async () => {
    await writeFiles(withContent(5, 5));
    const res = await status();
    expect(res.mineVersion.state).toBe('unsupported');
    expect(res.mineVersion.code).toBe('VER-FUTURE');
  });

  it('(e) reports a non-integer version as unknown, with the code', async () => {
    await writeFiles(withContent('v4', 4));
    const res = await status();
    expect(res.mineVersion).toEqual({
      state: 'unknown',
      projectVersion: null,
      configVersion: 4,
      code: 'VER-NOT-INT',
    });
    expect(codes(res)).toContain('VER-NOT-INT');
  });

  it.each([
    ['03', '03'],
    ['04', '04'],
    ['4', '04'],
  ])('(e1) a leading zero is not a canonical integer — project.md %j · config.yaml %j is unreadable', async (pv, cv) => {
    await writeFiles(withContent(pv, cv));
    const res = await status();
    expect(res.mineVersion.state).toBe('unknown');
    expect(res.mineVersion.code).toBe('VER-NOT-INT');
    expect(res.truths).toEqual([]);
    expect(res.currentTruths).toBeUndefined();
  });

  it('(e2) an absent project.md is unknown AND named', async () => {
    await writeFiles({ '.weavedoc/config.yaml': configYaml(4) });
    const res = await status();
    expect(res.mineVersion.code).toBe('VER-NOT-INT');
    expect(codes(res)).toContain('PROJ-MISSING');
  });

  it('(e3) with neither record present the mine is uninitialized, not broken', async () => {
    // What installing the runtime leaves behind before `weavedoc init` runs.
    await writeFiles({ '.weavedoc/VERSION': '0.7.14\n' });
    const res = await status();
    expect(res.mineVersion).toEqual({ state: 'uninitialized', projectVersion: null, configVersion: null });
    expect(res.parseErrors).toBeUndefined();
    expect(res.truths).toEqual([]);
  });

  it('(e4) project.md without config.yaml stays unreadable', async () => {
    await writeFiles({ 'project.md': projectMd(4) });
    const res = await status();
    expect(res.mineVersion).toMatchObject({ state: 'unknown', projectVersion: 4, configVersion: null, code: 'VER-NOT-INT' });
  });
});

// ---------------------------------------------------------------------------------------------
// Task 7.4 — every degrade path
// ---------------------------------------------------------------------------------------------

describe('weavedocStatusService — partial failures (Task 7.4)', () => {
  it('(b) drops a card whose frontmatter never closes, but still counts the file', async () => {
    await writeFiles({
      ...v4Base(),
      'truths/t001.md': '---\nid: t001\nclaim: x\nsource: m001\n',
      'truths/t002.md': card({ id: 't002', claim: 'y', source: 'm001', tags: '[a]' }),
    });
    const res = await status();
    expect(res.truths.map((t) => t.id)).toEqual(['t002']);
    expect(res.derived.counts.truths).toBe(2);
    expect(messages(res)).toContain('never closed');
  });

  it('(c) keeps an out-of-enum provenance verbatim and names it', async () => {
    await writeFiles({
      ...v4Base(),
      'truths/t001.md': card({ id: 't001', claim: 'x', source: 'm001', tags: '[a]', provenance: 'guessed' }),
    });
    const res = await status();
    expect(res.truths[0].provenance).toBe('guessed');
    expect(codes(res)).toContain('PROV-ENUM');
    expect(res.derived.provenance).toEqual({ stated: 0, adopted: 0, derived: 0 });
  });

  it('(d1) an absent conflicts.json is UNKNOWN, never an empty list', async () => {
    await writeFiles(v4Base());
    const res = await status();
    expect(res.machineState.conflictsState).toBe('unknown');
    expect(res.derived.openItems.conflicts).toBeNull();
    expect(codes(res)).toContain('STATE-MISSING');
  });

  it('(d2) broken JSON is UNKNOWN, never an empty list', async () => {
    await writeFiles({
      ...v4Base(),
      '.weavedoc-state/conflicts.json': '{ "version": 1, "open": [',
      '.weavedoc-state/id-sequences.json': '{}',
    });
    const res = await status();
    expect(res.machineState.conflictsState).toBe('unknown');
    expect(res.machineState.conflicts).toEqual([]);
    expect(res.derived.openItems.conflicts).toBeNull();
    expect(codes(res)).toContain('STATE-MALFORMED');
  });

  it('(d3) a key outside the closed vocabulary refuses the whole store', async () => {
    await writeFiles({
      ...v4Base(),
      '.weavedoc-state/conflicts.json': JSON.stringify({
        version: 1,
        open: [
          {
            id: 'c001',
            targets: ['t001'],
            candidates: [{ claim: 'a', source: 'm001' }],
            created: '2026-08-12',
            winner: 't001',
          },
        ],
      }),
      '.weavedoc-state/id-sequences.json': '{}',
    });
    const res = await status();
    expect(res.machineState.conflictsState).toBe('unknown');
    expect(res.machineState.conflicts).toEqual([]);
    expect(res.derived.openItems.conflicts).toBeNull();
    expect(messages(res)).toContain('CONF-KEY-UNKNOWN');
  });

  /** Three converted materials and their exact lines — the verify ledger's material rows bind these. */
  const threeMaterials = () => {
    const lines = ['m001', 'm002', 'm003'].map((id) => materialLines({ id, status: 'converted' }, [`본문 ${id}`]));
    return {
      lines,
      files: Object.fromEntries(lines.map((l, i) => [`materials/m00${i + 1}/converted.md`, l.join('\n')])),
    };
  };

  it('(e) quarantines an id whose last verify row is malformed', async () => {
    const { lines, files } = threeMaterials();
    await writeFiles({
      ...v4Base(),
      ...files,
      'truths/verify-ledger.tsv': tsv('sidecar', [
        ['m001', materialDigestOf(lines[0]), 'verified', '2', 'full'], // five columns
        ['m002', 'not-a-digest', 'verified', '2', 'full', '2026-08-14'],
        ['m003', materialDigestOf(lines[2]), 'verified', '2', 'full', '2026-02-30'], // not a calendar date
      ]),
    });
    const res = await status();
    expect(res.materials.map((m) => m.verification)).toEqual(['unrecorded', 'unrecorded', 'unrecorded']);
    expect(codes(res)).toContain('LEDGER-MALFORMED');
  });

  it('(e2) a later valid row rehabilitates an earlier malformed one', async () => {
    const { lines, files } = threeMaterials();
    await writeFiles({
      ...v4Base(),
      ...files,
      'truths/verify-ledger.tsv': tsv('sidecar', [
        ['m001', 'not-a-digest', 'verified', '1', 'full', '2026-08-13'],
        ['m001', materialDigestOf(lines[0]), 'verified', '2', 'full', '2026-08-14'],
      ]),
    });
    const res = await status();
    expect(res.materials[0].verification).toBe('verified');
  });

  it('(f) a verify row with an empty id column voids the whole file', async () => {
    const { lines, files } = threeMaterials();
    await writeFiles({
      ...v4Base(),
      ...files,
      'truths/verify-ledger.tsv': tsv('sidecar', [
        ['m001', materialDigestOf(lines[0]), 'verified', '2', 'full', '2026-08-14'],
        ['', HEX_A, 'verified', '2', 'full', '2026-08-14'],
      ]),
    });
    const res = await status();
    expect(res.materials[0].verification).toBe('unrecorded');
    expect(messages(res)).toContain('no id');
  });

  describe('(g) the intake ledger folds conservatively', () => {
    const twoMaterials = () => ({
      ...v4Base(),
      'materials/m001/converted.md': materialLines({ id: 'm001', status: 'converted' }).join('\n'),
      'materials/m002/converted.md': materialLines({ id: 'm002', status: 'converted' }).join('\n'),
    });
    const intakeCodes = (res: WeavedocStatus) => codes(res).filter((c) => c === 'MAT-INTAKE-LEDGER');
    const expectPartition = (res: WeavedocStatus) => {
      const total = Object.values(res.derived.intake).reduce((a, b) => a + b, 0);
      expect(total).toBe(res.derived.counts.materials);
    };

    it('(g-1) an absent ledger is not damage — every material reads undeclared', async () => {
      await writeFiles(twoMaterials());
      const res = await status();
      expect(res.materials.map((m) => m.intake)).toEqual(['undeclared', 'undeclared']);
      expect(intakeCodes(res)).toEqual([]);
      expectPartition(res);
    });

    it('(g-2) a six-column row folds only its own material', async () => {
      await writeFiles({
        ...twoMaterials(),
        'materials/intake-ledger.tsv': tsv('intake', [
          ['m001', HEX_A, 'declared', '1', HEX_B, '받았음'], // six columns
          ['m002', HEX_A, 'declared', '1', HEX_B, '받았음', '2026-08-14'],
        ]),
      });
      const res = await status();
      expect(Object.fromEntries(res.materials.map((m) => [m.id, m.intake]))).toEqual({
        m001: 'undeclared',
        m002: 'declared',
      });
      expect(intakeCodes(res)).toHaveLength(1);
      expectPartition(res);
    });

    it('(g-3) a row with no id voids the ledger for every material', async () => {
      await writeFiles({
        ...twoMaterials(),
        'materials/intake-ledger.tsv': tsv('intake', [
          ['m001', HEX_A, 'declared', '1', HEX_B, '받았음', '2026-08-14'],
          ['m002', HEX_A, 'declared', '1', HEX_B, '받았음', '2026-08-14'],
          ['', HEX_A, 'declared', '1', HEX_B, '받았음', '2026-08-14'],
        ]),
      });
      const res = await status();
      expect(res.materials.map((m) => m.intake)).toEqual(['undeclared', 'undeclared']);
      expect(intakeCodes(res)).toHaveLength(1);
      expectPartition(res);
    });

    it('(g-4) a row claiming a binding it never computed is NOT a declaration', async () => {
      await writeFiles({
        ...twoMaterials(),
        'materials/intake-ledger.tsv': tsv('intake', [
          // Structurally perfect — seven columns, real date, non-empty note, a word
          // in the vocabulary — and yet it binds nothing: no source digest, no
          // count, no copy digest. Passing this through is provenance false green.
          ['m001', '-', 'declared', '-', '-', '받았음', '2026-08-14'],
          ['m002', HEX_A, 'declared', '1', HEX_B, '받았음', '2026-08-14'],
        ]),
      });
      const res = await status();
      expect(Object.fromEntries(res.materials.map((m) => [m.id, m.intake]))).toEqual({
        m001: 'undeclared',
        m002: 'declared',
      });
      expect(intakeCodes(res)).toHaveLength(1);
      expectPartition(res);
    });

    it('(g-5) a ghost row is diagnosed without breaking the partition', async () => {
      await writeFiles({
        ...v4Base(),
        'materials/m001/converted.md': materialLines({ id: 'm001', status: 'converted' }).join('\n'),
        'materials/intake-ledger.tsv': tsv('intake', [
          ['m001', HEX_A, 'declared', '1', HEX_B, '받았음', '2026-08-14'],
          ['m009', HEX_A, 'declared', '1', HEX_B, '받았음', '2026-08-14'],
        ]),
      });
      const res = await status();
      expect(res.materials[0].intake).toBe('declared');
      expect(res.derived.intake.declared).toBe(1);
      expect(intakeCodes(res)).toHaveLength(1);
      expect(messages(res)).toContain('m009');
      expectPartition(res);
    });

    it("(g-6) a retracted material's intake row is reported NOWHERE", async () => {
      // The ledger is append-only, so retracting a material is SUPPOSED to leave
      // its declaration behind, and `attest` refuses retracted ids outright — no
      // action is available and none is owed. A diagnostic nobody can act on is
      // noise that teaches people to skim the ones that matter, so this row
      // earns silence rather than a gentler banner. Only an id with NO material
      // at all (g-5) is real drift and keeps error weight.
      await writeFiles({
        ...v4Base(),
        'materials/m001/converted.md': materialLines({ id: 'm001', status: 'retracted' }).join('\n'),
        'materials/m002/converted.md': materialLines({ id: 'm002', status: 'converted' }).join('\n'),
        'materials/intake-ledger.tsv': tsv('intake', [
          ['m001', HEX_A, 'declared', '1', HEX_B, '받았음', '2026-08-14'],
          ['m002', HEX_A, 'declared', '1', HEX_B, '받았음', '2026-08-14'],
        ]),
      });
      const res = await status();

      expect(intakeCodes(res)).toEqual([]);
      // At NO severity: the point is silence, not a quieter noise. Naming the id
      // catches a future "helpful" notice sneaking the row back onto the screen.
      expect((res.parseErrors ?? []).filter((e) => e.message.includes('m001'))).toEqual([]);
      expectPartition(res);
    });
  });

  it('(h) a changelog whose only `confirmed:` mentions are prose leaves every block unconfirmed', async () => {
    await writeFiles({
      ...v4Base(),
      'truths/changelog.md': [
        '# 변경 로그',
        '',
        '| 마커 | 뜻 |',
        '| --- | --- |',
        '| `confirmed:` | 사용자가 델타를 확인한 표시 |',
        '',
        '`confirmed:` 대상 — 마지막 확인 이후의 모든 블록.',
        '',
        '## 2026-08-01 map',
        '- added: t001 [stated] a',
        '- confirmed: (대기)',
        '',
        '## 2026-08-02 map',
        '- removed: t002 (근거 없음)',
        '',
      ].join('\n'),
    });
    const res = await status();
    expect(res.changelog.lastConfirmed).toBeNull();
    expect(res.changelog.unconfirmedBlocks.map((b) => b.date)).toEqual(['2026-08-01', '2026-08-02']);
    expect(res.derived.openItems.unconfirmedDeltaBlocks).toBe(2);
  });

  it('(i) names an unterminated comment that hides the Human queue', async () => {
    await writeFiles({
      ...v4Base(),
      'truths/verify.md': [
        '---',
        'status: in-progress',
        'round: 1',
        '---',
        '',
        '## Human queue',
        '- [open] [recommended] 보이는 항목',
        '',
        '<!-- 여기서부터 닫히지 않는다',
        '- [open] [user-only] 숨은 항목',
        '',
      ].join('\n'),
    });
    const res = await status();
    expect(codes(res)).toContain('HQ-UNTERMINATED-COMMENT');
    expect(res.verify.humanQueue).toHaveLength(1);
    expect(res.derived.openItems.humanQueueOpen.recommended).toBe(1);
  });

  it('(j) `- (없음)` under `# Open` is a malformed register entry, not "no gaps"', async () => {
    await writeFiles({
      ...v4Base(),
      'gaps.md': ['# Open', '', '- (없음)', '', '# Accepted', ''].join('\n'),
    });
    const res = await status();
    expect(res.gaps).toHaveLength(1);
    expect(res.gaps[0]).toMatchObject({ section: 'open', malformed: true });
    expect(res.gaps[0].kind).toBeUndefined();
    expect(res.derived.openItems.gaps).toBe(0);
    expect(res.derived.openItems.gapsMalformed).toBe(1);
  });

  it('(j2) a duplicated register section is named', async () => {
    await writeFiles({
      ...v4Base(),
      'gaps.md': ['# Open', '', '# Open', '', '# Accepted', ''].join('\n'),
    });
    const res = await status();
    expect(codes(res)).toContain('COMP-MALFORMED');
  });

  it('(k) a configured path escaping the root falls back per key', async () => {
    await writeFiles({
      '.weavedoc/config.yaml': [
        'version: 4',
        'language: ko',
        'paths:',
        '  inbox: inbox',
        '  materials: ../outside',
        '  truths: truths',
        '  documents: documents',
        '',
      ].join('\n'),
      'project.md': projectMd(4),
    });
    const res = await status();
    expect(res.config.paths.materials).toBe('materials');
    expect(res.config.paths.truths).toBe('truths');
    expect(messages(res)).toContain('escapes the project root');
  });

  it('(l) a material folder with no converted.md is not a material', async () => {
    await writeFiles({
      ...v4Base(),
      'materials/m001/converted.md': materialLines({ id: 'm001', status: 'converted' }).join('\n'),
      'materials/m002/source.md': 'raw only',
    });
    const res = await status();
    expect(res.materials.map((m) => m.id)).toEqual(['m001']);
    expect(res.derived.counts.materials).toBe(1);
    expect(codes(res)).toContain('MAT-NO-CONVERTED');
  });

  it('(l2) a retracted material stays listed but leaves every population', async () => {
    await writeFiles({
      ...v4Base(),
      'materials/m001/converted.md': materialLines({ id: 'm001', status: 'converted' }).join('\n'),
      'materials/m002/converted.md': materialLines({ id: 'm002', status: 'retracted' }).join('\n'),
      'materials/intake-ledger.tsv': tsv('intake', [
        ['m001', HEX_A, 'declared', '1', HEX_B, '받았음', '2026-08-14'],
      ]),
    });
    const res = await status();
    // A withdrawal is a signal, not an absence — the material is still shown...
    expect(res.materials.map((m) => m.id)).toEqual(['m001', 'm002']);
    expect(res.materials[1].status).toBe('retracted');
    // ...but it grounds nothing, so it leaves the denominator census counts and
    // both rollups. Drop that filter and counts.materials drifts from `census`.
    expect(res.derived.counts.materials).toBe(1);
    expect(res.derived.intake).toEqual({
      declared: 1,
      anchored: 0,
      'no-source': 0,
      'legacy-unbound': 0,
      undeclared: 0,
    });
    const verificationTotal = Object.values(res.derived.verification.materials).reduce(
      (a, b) => a + b,
      0,
    );
    expect(verificationTotal).toBe(1);
  });

  it('(m) an out-of-enum material origin stays verbatim and is named', async () => {
    await writeFiles({
      ...v4Base(),
      'materials/m001/converted.md': materialLines({ id: 'm001', origin: 'telepathy', status: 'converted' }).join('\n'),
    });
    const res = await status();
    expect(res.materials[0].origin).toBe('telepathy');
    expect(codes(res)).toContain('MAT-ENUM');
  });

  it('(n) a document folder with no plan.md is skipped and named', async () => {
    await writeFiles({
      ...v4Base(),
      'documents/orphan/final.md': '# 본문\n',
    });
    const res = await status();
    expect(res.documents).toEqual([]);
    expect(codes(res)).toContain('PLAN-MISSING');
  });

  it('(o) a document holding both final shapes is multi and named', async () => {
    await writeFiles({
      ...v4Base(),
      'documents/doc-a/plan.md': ['---', 'doc_id: doc-a', 'status: done', '---', ''].join('\n'),
      'documents/doc-a/final.md': '# 단일\n',
      'documents/doc-a/final/index.md': '# 다중\n',
    });
    const res = await status();
    expect(res.documents[0].outputMode).toBe('multi');
    expect(codes(res)).toContain('GATE-DUAL-FINAL');
  });

  it('(p) an out-of-enum plan status stays verbatim and is named', async () => {
    await writeFiles({
      ...v4Base(),
      'documents/doc-a/plan.md': ['---', 'doc_id: doc-a', 'status: shipped', '---', ''].join('\n'),
    });
    const res = await status();
    expect(res.documents[0].status).toBe('shipped');
    expect(codes(res)).toContain('PLAN-ENUM');
  });

  it('(q) a value holding a colon is content, not a broken mapping', async () => {
    await writeFiles({
      ...v4Base(),
      'truths/t001.md': card({ id: 't001', claim: '§4.4 프로의식: 대외 vs 사적 태도', source: 'm001', tags: '[a]' }),
    });
    const res = await status();
    expect((res.parseErrors ?? []).filter((e) => e.source === 'truth')).toEqual([]);
    expect(res.truths[0].claim).toBe('§4.4 프로의식: 대외 vs 사적 태도');
  });

  it('(s) a list the runtime refuses is UNKNOWN with its reason — never zero counts', async () => {
    await writeFiles({
      ...v4Base(),
      ...SOUND_STATE,
      'truths/t001.md': card({ id: 't001', claim: 'a', source: 'm001', tags: '[a]' }),
      '.weavedoc-state/currency-review.json': '{ "version": 1, "pending": [',
    });
    const res = await status();
    expect(res.currentTruths).toMatchObject({ state: 'unknown', reason: 'currency-unreadable' });
    expect(res.currentTruths?.summary).toBeUndefined();
    expect(res.truths[0].judgment).toBeUndefined();
    const runtime = (res.parseErrors ?? []).find((e) => e.source === 'runtime');
    expect(runtime?.file).toBe('.weavedoc-state/currency-review.json');
    expect(runtime?.message).toContain('unknown, not zero');
  });

  it('(r) an unrecognized question state is surfaced, never dropped', async () => {
    await writeFiles({
      ...v4Base(),
      'questions.md': [
        '- [open] 열린 질문',
        '- [proposed] 후보가 올라온 질문',
        '- [answered] 닫힌 질문',
        '- [maybe] 어휘 밖',
        '- 태그 없음',
        '  - 컬럼0 부모 없는 고아는 위 항목의 continuation',
        '',
      ].join('\n'),
    });
    const res = await status();
    expect(res.derived.openItems.questions).toBe(2);
    expect(res.derived.openItems.questionsUnrecognized).toBe(2);
    // A prose archive with entries the grammar cannot route is a normal file,
    // not a broken one — questions.md is the ledger no validator reads.
    expect((res.parseErrors ?? []).filter((e) => e.source === 'questions')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Task 7.5 — digest comparison
// ---------------------------------------------------------------------------------------------

describe('weavedocStatusService — digest comparison (Task 7.5)', () => {
  const ledgerFor = (id: string, digest: string) =>
    tsv('sidecar', [[id, digest, 'verified', '2', 'full', '2026-08-14']]);

  it('(c) a lifecycle stamp on the frontmatter status does NOT move the material digest', async () => {
    const lines = materialLines({ id: 'm001', title: '계약서', status: 'converted' }, ['본문 한 줄']);
    await writeFiles({
      ...v4Base(),
      'materials/m001/converted.md': lines.join('\n'),
      'truths/verify-ledger.tsv': ledgerFor('m001', materialDigestOf(lines)),
    });
    expect((await status()).materials[0].verification).toBe('verified');

    // `refine` stamps `used` at consecration — the verification must survive it.
    await writeFiles({
      'materials/m001/converted.md': lines
        .map((l) => (l === 'status: converted' ? 'status: used' : l))
        .join('\n'),
    });
    const after = await status();
    expect(after.materials[0].status).toBe('used');
    expect(after.materials[0].verification).toBe('verified');
  });

  it('(d) a body line spelling `status:` is content and moving it stales the material', async () => {
    const lines = materialLines({ id: 'm001', status: 'converted' }, ['status: 진행중', '본문']);
    await writeFiles({
      ...v4Base(),
      'materials/m001/converted.md': lines
        .map((l) => (l === 'status: 진행중' ? 'status: 완료' : l))
        .join('\n'),
      'truths/verify-ledger.tsv': ledgerFor('m001', materialDigestOf(lines)),
    });
    expect((await status()).materials[0].verification).toBe('stale');
  });

  it('(e) a CRLF material digests the same as its LF twin', async () => {
    const lines = materialLines({ id: 'm001', status: 'converted' }, ['본문 한 줄']);
    await writeFiles({
      ...v4Base(),
      'materials/m001/converted.md': lines.join('\r\n'),
      'truths/verify-ledger.tsv': ledgerFor('m001', materialDigestOf(lines)),
    });
    expect((await status()).materials[0].verification).toBe('verified');
  });

  it('(f) an unreadable ledger leaves units unrecorded rather than inventing an unknown bucket', async () => {
    await writeFiles({ ...v4Base(), 'materials/m001/converted.md': materialLines({ id: 'm001', status: 'converted' }).join('\n') });
    // A DIRECTORY wearing the ledger's name: it exists, and its bytes cannot be read.
    await fs.mkdir(path.join(root, 'truths', 'verify-ledger.tsv'), { recursive: true });
    const res = await status();
    expect(res.materials[0].verification).toBe('unrecorded');
    expect(codes(res)).toContain('LEDGER-UNREADABLE');
    // A ledger nobody can read IS a failure — it must keep full error weight.
    const unreadable = (res.parseErrors ?? []).find((e) => e.code === 'LEDGER-UNREADABLE');
    expect(unreadable?.severity ?? 'error').toBe('error');
  });

  it('(g) the v1 material fallback stays shut over a dead ledger', async () => {
    await writeFiles({
      ...v4Base(),
      'materials/m001/converted.md': materialLines({ id: 'm001', status: 'verified' }).join('\n'),
    });
    // Live ledger, no row for m001 -> the material's own `status: verified` is legacy history.
    await writeFiles({
      'truths/verify-ledger.tsv': tsv('sidecar', [
        ['t001', HEX_A, 'verified', '1', 'full', '2026-08-14'],
      ]),
    });
    expect((await status()).materials[0].verification).toBe('legacy-unbound');

    // Void the ledger with a headless row: nothing may be promoted over it.
    await writeFiles({
      'truths/verify-ledger.tsv': tsv('sidecar', [
        ['t001', HEX_A, 'verified', '1', 'full', '2026-08-14'],
        ['', HEX_A, 'verified', '1', 'full', '2026-08-14'],
      ]),
    });
    expect((await status()).materials[0].verification).toBe('unrecorded');
  });

  it('(h) reports an origin-token-less legacy row as a notice, not a parse failure', async () => {
    // A pre-0.3.2 migration minted material rows off the truths lane. Refusing
    // them as material evidence is the contract working; the ledger itself
    // parsed end to end, so nothing here may read as a broken artifact.
    await writeFiles({
      ...v4Base(),
      'materials/m001/converted.md': materialLines({ id: 'm001', status: 'converted' }).join('\n'),
      'truths/verify-ledger.tsv': tsv('sidecar', [
        ['m001', '-', 'legacy-unbound', '-', 'v1-truths-ledger', '2026-08-14'],
      ]),
      // A mine carries its machine state; without it the fail-closed STATE-*
      // diagnostics fire and this case could not tell "sound mine" from "quiet".
      '.weavedoc-state/conflicts.json': JSON.stringify({ version: 1, open: [] }),
      '.weavedoc-state/id-sequences.json': JSON.stringify({ truth: 0, material: 1, conflict: 0 }),
    });

    const res = await status();
    const notices = (res.parseErrors ?? []).filter((e) => e.severity === 'notice');
    const failures = (res.parseErrors ?? []).filter((e) => (e.severity ?? 'error') === 'error');

    expect(notices).toHaveLength(1);
    expect(notices[0].message).toContain('m001');
    expect(notices[0].file).toBe('truths/verify-ledger.tsv');
    // A notice is not automatically "nothing to do": this one leaves the
    // materials unverified, and the upstream rule is that such a mine needs a
    // re-verify pass. Saying otherwise would be a comfortable lie.
    expect(notices[0].message).toContain('re-verify');
    expect(notices[0].message).toContain('unverified');
    // The load-bearing half: a sound mine raises NOTHING at error weight, which
    // is what keeps the overview's alert banner off a healthy migrated mine.
    expect(failures).toEqual([]);
    // The row is still ignored as evidence — the notice describes a real refusal.
    expect(res.materials[0].verification).toBe('unrecorded');
  });

  it('(i) compresses a run of legacy ids the way the CLI reports them', async () => {
    // A migrated mine names seventeen of these at once; spelled out one by one
    // the list was most of a phone screen.
    const files: Record<string, string> = { ...v4Base() };
    const rows: string[][] = [];
    for (const id of ['m001', 'm002', 'm003', 'm004', 'm007']) {
      files[`materials/${id}/converted.md`] = materialLines({ id, status: 'converted' }).join('\n');
      rows.push([id, '-', 'legacy-unbound', '-', 'v1-truths-ledger', '2026-08-14']);
    }
    files['truths/verify-ledger.tsv'] = tsv('sidecar', rows);
    await writeFiles(files);

    const message = (await status()).parseErrors?.find((e) => e.severity === 'notice')?.message;

    // The run collapses; the id standing alone stays spelled out.
    expect(message).toContain('m001-m004 m007');
    expect(message).not.toContain('m002 m003');
  });
});

// ---------------------------------------------------------------------------------------------
// Task 7.6 — mine shapes
// ---------------------------------------------------------------------------------------------

describe('weavedocStatusService — mine shapes (Task 7.6)', () => {
  it('an empty v4 mine returns empty collections and a judged zero, not failures', async () => {
    await writeFiles({
      ...v4Base(),
      '.weavedoc-state/conflicts.json': JSON.stringify({ version: 1, open: [] }),
      '.weavedoc-state/id-sequences.json': JSON.stringify({ truth: 0 }),
    });
    const res = await status();
    expect(res.mineVersion.state).toBe('supported');
    expect(res.truths).toEqual([]);
    expect(res.materials).toEqual([]);
    expect(res.documents).toEqual([]);
    expect(res.questions).toEqual([]);
    expect(res.gaps).toEqual([]);
    expect(res.catalog).toEqual({ exists: false, rows: [] });
    expect(res.changelog.exists).toBe(false);
    expect(res.verify.exists).toBe(false);
    expect(res.machineState.conflictsState).toBe('ok');
    expect(res.derived.openItems.conflicts).toBe(0);
    // Zero cards is a judged answer, not an unknown one.
    expect(res.currentTruths).toMatchObject({ state: 'ok', summary: { total: 0 } });
    expect(res.parseErrors).toBeUndefined();
  });

  it('an empty documents directory is zero documents, not a failure', async () => {
    await writeFiles(v4Base());
    await fs.mkdir(path.join(root, 'documents'), { recursive: true });
    const res = await status();
    expect(res.documents).toEqual([]);
    expect(res.derived.counts.documents).toBe(0);
  });

  it('counts full-text cards by their declaration alone — never by a claim that reads like one', async () => {
    await writeFiles({
      ...v4Base(),
      'truths/t001.md': card({ id: 't001', claim: '가사', source: 'm001', tags: '[a]', full_text: 'true' }),
      'truths/t002.md': card({ id: 't002', claim: '가사 전문', source: 'm001', tags: '[a]' }),
      'truths/t003.md': card({ id: 't003', claim: '체크리스트', source: 'm001', tags: '[a]', full_text: 'false' }),
    });
    const res = await status();
    expect(res.truths.map((t) => t.fullText)).toEqual([true, false, false]);
    expect(res.derived.counts.fullText).toBe(1);
  });

  /**
   * AC1's own half: the parser reads THROUGH config.paths instead of the contract
   * defaults. Every other fixture writes the default folder names, so a build that
   * dropped `config.paths` and hardcoded them would look identical — this is the
   * only case that separates the two, and it covers both ledger lanes as well
   * (they are joined onto paths.truths / paths.materials). The trailing slash on
   * `materials:` doubles as the normalisation assertion.
   */
  it('parses a mine whose folders are relocated by config.paths', async () => {
    const t001 = card({ id: 't001', claim: '이전된 카드', source: 'm001', tags: '[범위]' });
    const m001 = materialLines({ id: 'm001', status: 'converted' });
    await writeFiles({
      '.weavedoc/config.yaml': [
        'version: 4',
        'language: ko',
        'paths:',
        '  inbox: 수신함',
        '  materials: mats/',
        '  truths: knowledge',
        '  documents: docs',
        '',
      ].join('\n'),
      'project.md': projectMd(4),
      'knowledge/t001.md': t001,
      'knowledge/verify-ledger.tsv': tsv('verification sidecar', [
        ['m001', materialDigestOf(m001), 'verified', '1', 'full', '2026-08-14'],
      ]),
      'mats/m001/converted.md': m001.join('\n'),
      'mats/intake-ledger.tsv': tsv('intake', [
        ['m001', HEX_A, 'declared', '1', HEX_B, '받았음', '2026-08-14'],
      ]),
      'docs/memo/plan.md': ['---', 'doc_id: memo', 'doc_type: 메모', 'status: planned', '---', '', ''].join(
        '\n',
      ),
      '.weavedoc-state/conflicts.json': JSON.stringify({ version: 1, open: [] }),
      '.weavedoc-state/id-sequences.json': JSON.stringify({ truth: 1, material: 1 }),
      ...CURRENCY,
    });
    const res = await status();
    expect(res.config.paths).toEqual({
      inbox: '수신함',
      materials: 'mats',
      truths: 'knowledge',
      documents: 'docs',
    });
    expect(res.derived.counts).toMatchObject({ truths: 1, materials: 1, documents: 1 });
    expect(res.truths[0].filePath).toBe('knowledge/t001.md');
    expect(res.materials[0].filePath).toBe('mats/m001/converted.md');
    expect(res.documents[0].planPath).toBe('docs/memo/plan.md');
    // Both sidecars are addressed through the same two keys — and the runtime reads the same folders.
    expect(res.materials[0].verification).toBe('verified');
    expect(res.materials[0].intake).toBe('declared');
    expect(res.truths[0].judgment).toBeDefined();
    expect(res.parseErrors).toBeUndefined();
  });

  it('a generated index in truths/ is never a truth', async () => {
    await writeFiles({
      ...v4Base(),
      'truths/t001.md': card({ id: 't001', claim: 'a', source: 'm001', tags: '[a]' }),
      'truths/index.md': '- t001: a [m001] — [a]\n',
      'truths/tree.md': '## a\n- t001\n',
      'truths/coverage.md': '## m001\n- §1 → t001\n',
    });
    const res = await status();
    expect(res.truths.map((t) => t.id)).toEqual(['t001']);
    expect(res.derived.counts.truths).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Task 7.7 — the registration seam and the dispatch envelope
// ---------------------------------------------------------------------------------------------

describe('weavedocStatusService — provider registration (Task 7.7)', () => {
  it('(a) self-registers on module load', () => {
    expect(getMethodologyStatusProvider('weavedoc')).toBe(weavedocStatusService);
    expect(weavedocStatusService.methodology).toBe('weavedoc');
  });

  it('(b) the unified dispatch returns the weavedoc envelope', async () => {
    await writeFiles({
      ...v4Base(),
      'truths/t001.md': card({ id: 't001', claim: 'a', source: 'm001', tags: '[a]' }),
    });
    const envelope = await buildMethodologyStatus(root, 'weavedoc');
    expect(envelope.methodology).toBe('weavedoc');
    const payload = envelope.status as WeavedocStatus;
    expect(payload.mineVersion.state).toBe('supported');
    expect(payload.truths).toHaveLength(1);
    expect(payload.derived.counts.truths).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Story 45.5 Task 5 (WD-PARITY-003) — the other half of the partition contract
// ---------------------------------------------------------------------------------------------

/**
 * The client mirrors this service's `computeDerived` in `utils/weavedocArtifacts`
 * (`partitionHumanQueue` / `partitionQuestions` / `partitionGaps`), and its parity
 * test feeds those partitions the entries below while HAND-WRITING the roll-up
 * numbers into its fixture. That locks one direction only: if a rule moves HERE,
 * the client fixture keeps asserting the old numbers and stays green.
 *
 * This block writes the SAME entries as real files and asserts that
 * `derived.openItems` is what the client fixture claims. Move a server rule and
 * this goes red first.
 *
 * What it does NOT close (no overclaiming): the two entry lists are transcribed,
 * not shared. Edit both to the same wrong thing and both stay green. A shared
 * fixture in `@hammoc/shared` would close that, at the cost of shipping test data
 * in a published package — not worth it for this (Story 45.5 SM Decision 7).
 */
describe('weavedocStatusService — partition parity with the client mirror (Task 5)', () => {
  it('rolls the client fixture entries up to the client fixture numbers', async () => {
    await writeFiles({
      ...v4Base(),
      // Same eight entries as `HUMAN_QUEUE` in weavedocArtifacts.test.ts, as they
      // are spelled in verify.md.
      'truths/verify.md': [
        '---',
        'status: escalated',
        'round: 2',
        '---',
        '',
        '## Human queue',
        '- [open] [user-only] 세하 나이 확정',
        '- [open] [recommended] 레퍼런스 대조',
        '- [open] [machine] digest 재계산',
        '- [open] 태그가 없는 항목',
        '- [deferred] 태그가 없는 항목',
        '- [ruled] [user-only] 판정 완료',
        '- [ruled] 태그 없이 판정 완료',
        '- [deferred] [machine] 보류',
        '',
      ].join('\n'),
      // Same four `QUESTIONS`. The orphan goes FIRST because an indented bullet
      // only reads as an orphan while no column-0 bullet has claimed it.
      'questions.md': [
        '# 열린 질문',
        '  - 들여쓰기만 된 고아 줄',
        '- [open] 데뷔 시점은?',
        '- [proposed] 리더는 세하로?',
        '- [answered] 멤버 수는 5명',
        '',
      ].join('\n'),
      // Same five `GAPS`. `conf` is a trailing suffix on the line here; the client
      // fixture carries it as a field.
      'gaps.md': [
        '# Open',
        '',
        '- [declared] 연표 미확정 — conf: high',
        '- [reference] m012 참조 끊김 — conf: med',
        '- [symmetry] 멤버별 서술 불균형 — conf: low',
        '- 종류를 못 읽은 줄',
        '',
        '# Accepted',
        '',
        '- [declared] 의도적 공백 — conf: high',
        '',
      ].join('\n'),
    });

    const res = await status();

    expect(res.derived.openItems).toEqual({
      // conflicts.json is absent, so the open-conflict count is unknown, not zero.
      conflicts: null,
      questions: 2,
      questionsUnrecognized: 1,
      gaps: 2,
      gapsLowConf: 1,
      gapsMalformed: 1,
      humanQueueOpen: { userOnly: 1, recommended: 1, machine: 1, untagged: 3 }, // `[deferred] [machine]` waits untagged (RU-04.1 #23)
      unconfirmedDeltaBlocks: 0,
      staleDocuments: 0,
      // No documents: nothing for propagation to mark.
      propagationOwed: false,
    });

    // The entries themselves survive too — the counts above are a roll-up of these
    // lists, and the client partitions the same lists to fill its sections.
    expect(res.verify.humanQueue).toHaveLength(8);
    expect(res.questions).toHaveLength(4);
    expect(res.gaps).toHaveLength(5);
  });
});

// ---------------------------------------------------------------------------------------------
// Upstream 0.7.0 contract alignments — Human queue span, gap kind routing, superseded lines
// ---------------------------------------------------------------------------------------------

describe('weavedocStatusService — Human queue spans documents/*/review.md (upstream hqFiles)', () => {
  it('sums review.md queue entries with verify.md, tagging their source file', async () => {
    await writeFiles({
      ...v4Base(),
      'truths/verify.md': [
        '---',
        'status: in-progress',
        'round: 1',
        '---',
        '',
        '## Human queue',
        '- [open] [user-only] 진실 장부 항목',
        '',
      ].join('\n'),
      'documents/doc-a/plan.md': ['---', 'doc_id: doc-a', 'status: reviewing', '---', ''].join('\n'),
      'documents/doc-a/review.md': [
        '---',
        'round: 1',
        '---',
        '',
        '## Human queue',
        '- [open] [recommended] 문서 리뷰가 파킹한 항목',
        '- [ruled] 이미 판정된 항목',
        '',
      ].join('\n'),
    });
    const res = await status();
    // Order mirrors upstream hqFiles: verify.md first, then the sorted docs.
    expect(res.verify.humanQueue).toHaveLength(3);
    expect(res.verify.humanQueue[0]).toMatchObject({ state: 'open', ownership: 'user-only' });
    expect(res.verify.humanQueue[0].file).toBeUndefined();
    expect(res.verify.humanQueue[1]).toMatchObject({
      state: 'open',
      ownership: 'recommended',
      file: 'documents/doc-a/review.md',
    });
    expect(res.derived.openItems.humanQueueOpen).toEqual({
      userOnly: 1,
      recommended: 1,
      machine: 0,
      untagged: 0,
    });
  });

  it('a review.md queue alone still surfaces — an absent verify.md is not "nothing waiting"', async () => {
    await writeFiles({
      ...v4Base(),
      'documents/doc-a/plan.md': ['---', 'doc_id: doc-a', 'status: reviewing', '---', ''].join('\n'),
      'documents/doc-a/review.md': [
        '## Human queue',
        '- [open] [user-only] 유일하게 열린 항목',
        '',
      ].join('\n'),
    });
    const res = await status();
    expect(res.verify.exists).toBe(false);
    expect(res.verify.humanQueue).toHaveLength(1);
    expect(res.verify.humanQueue[0].file).toBe('documents/doc-a/review.md');
    expect(res.derived.openItems.humanQueueOpen.userOnly).toBe(1);
  });

  it('an unterminated comment in review.md gets the same HQ diagnostic as verify.md', async () => {
    await writeFiles({
      ...v4Base(),
      'documents/doc-a/plan.md': ['---', 'doc_id: doc-a', 'status: reviewing', '---', ''].join('\n'),
      'documents/doc-a/review.md': [
        '## Human queue',
        '- [open] [user-only] 보이는 항목',
        '',
        '<!-- 여기서부터 닫히지 않는다',
        '- [open] [user-only] 숨은 항목',
        '',
      ].join('\n'),
    });
    const res = await status();
    expect(codes(res)).toContain('HQ-UNTERMINATED-COMMENT');
    expect(res.verify.humanQueue).toHaveLength(1);
  });
});

describe('weavedocStatusService — gap kind routing (upstream countsAsGap)', () => {
  it('a wrong-word kind stays an OPEN gap; only a missing/blank slot is malformed', async () => {
    await writeFiles({
      ...v4Base(),
      'gaps.md': [
        '# Open',
        '',
        '- [refrence] 오타난 kind 를 단 실제 gap',
        '- 슬롯이 아예 없는 항목',
        '- [] 빈 슬롯 항목',
        '',
        '# Accepted',
        '',
      ].join('\n'),
    });
    const res = await status();
    const open = res.gaps.filter((g) => g.section === 'open');
    expect(open).toHaveLength(3);
    // "an unknown kind is a typo in a gap somebody filed" — routed, not dropped.
    expect(open[0].malformed).toBe(false);
    expect(open[0].kind).toBeUndefined();
    expect(open[1].malformed).toBe(true);
    expect(open[2].malformed).toBe(true);
    expect(res.derived.openItems.gaps).toBe(1);
    expect(res.derived.openItems.gapsMalformed).toBe(2);
    expect(messages(res)).toContain("kind 'refrence'");
  });
});

describe('weavedocStatusService — migrated-log superseded lines (schema changelog.line.kinds)', () => {
  it('counts `superseded:` bullets instead of silently dropping them from the delta', async () => {
    await writeFiles({
      ...v4Base(),
      'truths/changelog.md': [
        '## 2026-08-01 map',
        '- added: t001 새 진실',
        '- superseded: t000 → t001 (이주 이력)',
        '',
      ].join('\n'),
    });
    const res = await status();
    expect(res.changelog.unconfirmedBlocks).toHaveLength(1);
    const block = res.changelog.unconfirmedBlocks[0];
    expect(block.added).toBe(1);
    expect(block.superseded).toBe(1);
    expect(block.entries).toEqual([
      { kind: 'added', text: 't001 새 진실' },
      { kind: 'superseded', text: 't000 → t001 (이주 이력)' },
    ]);
  });
});

describe('weavedocStatusService — a one-pass runtime (WeaveDoc 0.9.0+) has no review step', () => {
  const mine = (version: string | undefined) =>
    writeFiles({
      ...v4Base(),
      ...(version !== undefined && { '.weavedoc/VERSION': version }),
      'truths/changelog.md': [
        '## 2026-07-20 map',
        '- confirmed: 2026-07-20 (blanket)',
        '',
        '## 2026-08-01 map',
        '- added: t001 [stated] 계약서 전문',
        '',
      ].join('\n'),
      'truths/verify.md': ['---', 'status: passed', 'round: 7', 'consecutive_passes: 2', '---', ''].join('\n'),
    });

  it.each(['0.9.0\n', '0.10.0\n'])('VERSION %j: nothing is unconfirmed and the loop count is history', async (version) => {
    await mine(version);
    const res = await status();
    // No step writes `confirmed:` any more, so a counted delta could only grow.
    expect(res.changelog).toMatchObject({ exists: true, lastConfirmed: '2026-07-20', confirmation: 'retired' });
    expect(res.changelog.unconfirmedBlocks).toEqual([]);
    expect(res.derived.openItems.unconfirmedDeltaBlocks).toBe(0);
    expect(res.verify.round).toBe(7);
    expect(res.verify.consecutivePasses).toBeUndefined();
  });

  it.each([
    ['0.8.0', '0.8.0\n'],
    ['a date stamp (up to 0.6.5)', '2026-08-08.37\n'],
    ['no VERSION file', undefined],
  ])('%s keeps the review step', async (_label, version) => {
    await mine(version);
    const res = await status();
    expect(res.changelog.confirmation).toBe('tracked');
    expect(res.changelog.unconfirmedBlocks.map((b) => b.date)).toEqual(['2026-08-01']);
    expect(res.derived.openItems.unconfirmedDeltaBlocks).toBe(1);
    expect(res.verify.consecutivePasses).toBe(2);
  });
});
