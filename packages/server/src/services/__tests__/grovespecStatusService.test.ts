/**
 * Story 42.1: Tests for grovespecStatusService — the GroveSpec implementation of
 * MethodologyStatusProvider. Real-fs mkdtemp fixtures (multi-file parsing makes
 * fs mocks brittle): each test writes `.grovespec/config.yaml`, `docs/tree.md`,
 * `docs/tasks/TASK-N.md`, and `.grovespec/review/*.yaml` into a temp project
 * root. Covers the happy path, every AC6 degrade path (out-of-enum status,
 * broken frontmatter, id ↔ tree mismatches, circular / dangling blocked_by,
 * config fallback + root-escape, multi-root forest), the brownfield /
 * greenfield shapes, and the provider registration seam + dispatch envelope.
 * The no-throw invariant is asserted implicitly: every case awaits getStatus.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import yaml from 'js-yaml';
import type { GrovespecStatusResponse } from '@hammoc/shared';
import { grovespecStatusService } from '../grovespecStatusService.js';
import { grovespecRuntimeDir } from '../../utils/bundledMethodology.js';
import {
  buildMethodologyStatus,
  getMethodologyStatusProvider,
} from '../methodologyStatusProvider.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'grovespec-status-'));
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

/**
 * Build a tasks/TASK-N.md file: YAML frontmatter + a minimal body. Arrays are
 * dumped inline (`blocked_by: [TASK-2]`) — the only form the runtime reads
 * (core.mjs fmValue is same-line only), so fixtures must model it.
 */
function taskFile(fields: Record<string, unknown>): string {
  return `---\n${yaml.dump(fields, { flowLevel: 1 })}---\n\n## Overview\nfixture\n`;
}

function errorsBySource(res: GrovespecStatusResponse, source: string) {
  return (res.parseErrors ?? []).filter((e) => e.source === source);
}

/**
 * The evidence a passed + pending record must carry to be a gate (upstream
 * project.mjs tree/spec/resultSealReady) — every "sealed" fixture writes it.
 */
const TREE_SEAL = [
  'tree_digest: t1',
  'source_scope_digest: s1',
  'tree_evidence_mode: decomposition',
  'tree_evidence_digest: e1',
];
const SPEC_SEAL = ['spec_digest: s1', 'task_evidence_digest: e1'];
const RESULT_SEAL = ['spec_digest: s1', `reviewed_commit: ${'a'.repeat(40)}`, 'task_evidence_digest: e1'];

describe('grovespecStatusService — recheck ledger (ISSUE-152)', () => {
  const ledger = (entries: Array<Partial<Record<'node' | 'from' | 'need' | 'declared' | 'closed' | 'verdict', string>>>) =>
    ['candidates:', ...entries.flatMap((entry) => [
      `  - node: ${entry.node ?? 'TASK-2'}`,
      `    from: ${entry.from ?? 'TASK-1'}`,
      `    need: ${entry.need ?? "'shared contract changed'"}`,
      `    declared: ${entry.declared ?? '2026-10-04T00:00:00Z'}`,
      `    closed: ${entry.closed ?? "''"}`,
      `    verdict: ${entry.verdict ?? "''"}`,
    ]), ''].join('\n');
  const runNext = async (auto = false) => {
    const script = path.join((await grovespecRuntimeDir('1'))!, '.grovespec', 'bin', 'grovespec.mjs');
    try {
      return await promisify(execFile)(process.execPath, [script, 'next', ...(auto ? ['--auto'] : [])], { cwd: root });
    } catch (e) {
      return e as { stdout: string; stderr: string };
    }
  };

  beforeEach(async () => {
    await writeFiles({
      '.grovespec/config.yaml': 'version: 1\n',
      'docs/tree.md': '- TASK-1\n  - TASK-2\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', status: 'done' }),
      'docs/tasks/TASK-2.md': taskFile({ id: 'TASK-2', status: 'done' }),
    });
  });

  it('keeps done nodes done while reporting the armed recheck obligation', async () => {
    await writeFiles({
      '.grovespec/config.yaml': 'version: 1\n',
      'docs/tree.md': '- TASK-1\n  - TASK-2\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', status: 'done' }),
      'docs/tasks/TASK-2.md': taskFile({ id: 'TASK-2', status: 'done' }),
      '.grovespec/candidates.yaml': [
        'candidates:',
        '  - node: TASK-2',
        '    from: TASK-1',
        "    need: 'the shared contract changed'",
        '    declared: 2026-10-04T00:00:00Z',
        "    closed: ''",
        "    verdict: ''",
        '',
      ].join('\n'),
    });

    const res = await grovespecStatusService.getStatus(root);
    expect(res.derived.progress).toEqual({ done: 2, total: 2 });
    expect(res).toMatchObject({
      recheck: {
        state: 'armed',
        path: '.grovespec/candidates.yaml',
        armed: [{ node: 'TASK-2', from: 'TASK-1', need: 'the shared contract changed' }],
        waiting: [],
        broken: null,
      },
    });
    for (const auto of [false, true]) {
      expect((await runNext(auto)).stdout).toContain('next: recheck — 1 candidate(s)');
    }
  });

  it('distinguishes absent, authored empty, and closed ledgers without inventing work', async () => {
    expect((await grovespecStatusService.getStatus(root)).recheck).toEqual({
      state: 'absent', path: '.grovespec/candidates.yaml', open: [], armed: [], waiting: [], broken: null, waitProblems: [],
    });
    for (const text of [ledger([]), ledger([{ closed: '2026-10-04T01:00:00Z', verdict: "'untouched'" }])]) {
      await writeFiles({ '.grovespec/candidates.yaml': text });
      const res = await grovespecStatusService.getStatus(root);
      expect(res.recheck).toMatchObject({ state: 'empty', open: [], armed: [], waiting: [], broken: null });
      expect(errorsBySource(res, 'candidates')).toEqual([]);
    }
  });

  it('keeps pair identity, ledger order, mixed waiting, and quoted reasons', async () => {
    await writeFiles({
      '.grovespec/candidates.yaml': ledger([
        { from: 'TASK-9', need: "'not landed'" },
        { from: 'TASK-1', need: "'user''s changed contract'" },
        { node: 'TASK-3', from: 'TASK-1', need: 'another consumer' },
        { closed: '2026-10-04T01:00:00Z' },
      ]),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.recheck?.state).toBe('armed');
    expect(res.recheck?.open.map(({ node, from }) => [node, from])).toEqual([
      ['TASK-2', 'TASK-9'], ['TASK-2', 'TASK-1'], ['TASK-3', 'TASK-1'],
    ]);
    expect(res.recheck?.armed.map(({ node }) => node)).toEqual(['TASK-2', 'TASK-3']);
    expect(res.recheck?.armed[0].need).toBe("user's changed contract");
    expect(res.recheck?.waiting.map(({ from }) => from)).toEqual(['TASK-9']);
  });

  it.each([
    ['single-quoted done', "'done'", 'waiting'],
    ['double-quoted done', '"done"', 'armed'],
    ['raw done', 'done', 'armed'],
    ['inline-commented done', 'done # pending', 'waiting'],
    ['unfinished origin', 'approved', 'waiting'],
  ])('reads %s with runtime fmValue under custom task paths, even outside the tree', async (_label, status, state) => {
    await writeFiles({
      '.grovespec/config.yaml': 'version: 1\npaths:\n  tasks: work/nodes/\n',
      'work/nodes/TASK-9.md': `---\nstatus: ${status}\n---\n`,
      '.grovespec/candidates.yaml': ledger([{ from: 'TASK-9' }]),
    });
    expect((await grovespecStatusService.getStatus(root)).recheck?.state).toBe(state);
  });

  it.each([
    ['no top-level list', 'other:\n'],
    ['inline empty array', 'candidates: []\n'],
    ['scalar', 'candidates: null\n'],
    ['inline comment', 'candidates: # comment\n'],
    ['invalid target', 'candidates:\n  - node: TASK-X\n    from: TASK-1\n'],
    ['invalid origin', 'candidates:\n  - node: TASK-2\n    from: ../other\n'],
    ['duplicate direct id', 'candidates:\n  - node: TASK-2\n    node: TASK-3\n    from: TASK-1\n'],
  ])('reports runtime-broken %s as unknown obligations, never an empty success', async (_label, text) => {
    await writeFiles({ '.grovespec/candidates.yaml': text });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.recheck).toMatchObject({ state: 'broken', open: [], armed: [], waiting: [] });
    expect(res.recheck?.broken).toBeTruthy();
    expect(errorsBySource(res, 'candidates')).toHaveLength(1);
    expect((await runNext()).stdout).toContain('candidate ledger cannot be read');
  });

  it('preserves permissive runtime shapes instead of substituting a strict YAML grammar', async () => {
    await writeFiles({ '.grovespec/candidates.yaml': 'candidates:\n  node: TASK-2\n  from: TASK-1\n' });
    expect((await grovespecStatusService.getStatus(root)).recheck?.state).toBe('empty');
    await writeFiles({ '.grovespec/candidates.yaml': ledger([{ need: "'unclosed quote" }]) });
    expect((await grovespecStatusService.getStatus(root)).recheck?.state).toBe('armed');
    expect((await runNext()).stdout).toContain('next: recheck');
  });

  it('surfaces candidate read errors and does not disguise an unreadable origin as waiting', async () => {
    const candidatePath = path.join(root, '.grovespec/candidates.yaml');
    await fs.mkdir(candidatePath);
    const unreadableLedger = await grovespecStatusService.getStatus(root);
    expect(unreadableLedger.recheck?.state).toBe('broken');
    expect(unreadableLedger.recheck?.broken).toContain('unreadable .grovespec/candidates.yaml');
    await fs.rmdir(candidatePath);
    await writeFiles({ '.grovespec/candidates.yaml': ledger([{ from: 'TASK-9' }]) });
    await fs.mkdir(path.join(root, 'docs/tasks/TASK-9.md'));
    // The runtime refuses a Task it cannot read — status and next alike — so the
    // obligation is unknown, never waiting.
    const unreadableOrigin = await grovespecStatusService.getStatus(root);
    expect(unreadableOrigin.recheck?.state).toBe('broken');
    expect(unreadableOrigin.recheck?.broken).toContain('TASK-9.md');
    expect((await runNext()).stdout).toContain('TASK-9.md');
  });

  it('refreshes waiting → armed → closed → broken → recovered from disk', async () => {
    await writeFiles({ '.grovespec/candidates.yaml': ledger([{ from: 'TASK-9' }]) });
    expect((await grovespecStatusService.getStatus(root)).recheck?.state).toBe('waiting');
    await writeFiles({ 'docs/tasks/TASK-9.md': taskFile({ status: 'done' }) });
    expect((await grovespecStatusService.getStatus(root)).recheck?.state).toBe('armed');
    await writeFiles({ '.grovespec/candidates.yaml': ledger([{ from: 'TASK-9', closed: '2026-10-04T01:00:00Z' }]) });
    expect((await grovespecStatusService.getStatus(root)).recheck?.state).toBe('empty');
    await writeFiles({ '.grovespec/candidates.yaml': 'candidates: []\n' });
    expect((await grovespecStatusService.getStatus(root)).recheck?.state).toBe('broken');
    await writeFiles({ '.grovespec/candidates.yaml': ledger([]) });
    expect((await grovespecStatusService.getStatus(root)).recheck).toMatchObject({ state: 'empty', broken: null });
  });

  it('exposes waits refusal before an otherwise armed recheck without implementing a new scheduler', async () => {
    await writeFiles({
      '.grovespec/candidates.yaml': ledger([{}]),
      '.grovespec/waits.yaml': 'not_the_waits_list:\n',
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.recheck?.state).toBe('armed');
    expect(res.recheck?.waitProblems).toHaveLength(1);
    expect(errorsBySource(res, 'waits')).toHaveLength(1);
    for (const auto of [false, true]) {
      const { stdout } = await runNext(auto);
      expect(stdout).toContain('wait ledger cannot be read');
      expect(stdout).not.toContain('next: recheck');
    }
    await writeFiles({ '.grovespec/waits.yaml': 'waits:\n' });
    expect((await grovespecStatusService.getStatus(root)).recheck?.waitProblems).toEqual([]);
    expect((await runNext()).stdout).toContain('next: recheck');
  });

  it('reports a waits I/O error even when the candidate ledger is absent', async () => {
    await fs.mkdir(path.join(root, '.grovespec/waits.yaml'));
    const res = await grovespecStatusService.getStatus(root);
    expect(res.recheck?.state).toBe('absent');
    expect(res.recheck?.waitProblems?.[0]).toContain('unreadable .grovespec/waits.yaml');
    expect(errorsBySource(res, 'waits')).toHaveLength(1);
  });

  it('awaits origin reads and loads only the shipped runtime, never project code', async () => {
    await writeFiles({
      '.grovespec/candidates.yaml': ledger([{}]),
      '.grovespec/bin/lib/cmd-recheck.mjs': 'throw new Error("project code must not execute");\n',
    });
    const originalRead = fs.readFile.bind(fs);
    const spy = vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]).endsWith('TASK-1.md')) await new Promise((resolve) => setTimeout(resolve, 5));
      return originalRead(...args);
    });
    try {
      expect((await grovespecStatusService.getStatus(root)).recheck?.state).toBe('armed');
    } finally {
      spy.mockRestore();
    }
  });

  it('does not read a ledger after a foreign format closes the gate', async () => {
    await writeFiles({ '.grovespec/config.yaml': 'version: 99\n', '.grovespec/candidates.yaml': 'bad\n' });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.recheck).toBeUndefined();
    expect(errorsBySource(res, 'candidates')).toEqual([]);
  });

  it.each(['fidelity', 'decomposition'] as const)('preserves a reopened %s tree question before armed work on an all-done tree', async (mode) => {
    await writeFiles({
      '.grovespec/candidates.yaml': ledger([{}]),
      '.grovespec/review/tree.verify.yaml': [
        'status: in-progress', 'approved_by: pending', `tree_evidence_mode: ${mode} # reopened`,
        'do_not_raise:', '  - **free Markdown narrative', '',
      ].join('\n'),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.derived.progress).toEqual({ done: 2, total: 2 });
    expect(res.recheck?.state).toBe('armed');
    expect(res.reviews[0]).toMatchObject({ kind: 'tree-verify', treeEvidenceMode: mode, status: 'in-progress' });
    const { stdout } = await runNext();
    expect(stdout).toContain(`next: tree → grovespec-verify (the ${mode === 'fidelity' ? 'survey fidelity' : 'decomposition'} gate)`);
    expect(stdout).not.toContain('next: recheck');
  });

  it('does not reinterpret a quoted tree mode that the runtime treats as absent', async () => {
    await writeFiles({ '.grovespec/review/tree.verify.yaml': "status: in-progress\ntree_evidence_mode: 'fidelity'\n" });
    expect((await grovespecStatusService.getStatus(root)).reviews[0].treeEvidenceMode).toBeUndefined();
  });
});

describe('grovespecStatusService — happy path (Task 6.2)', () => {
  beforeEach(async () => {
    await writeFiles({
      '.grovespec/config.yaml': [
        'version: 1',
        'language: ko',
        'paths:',
        '  brief: docs/overview/brief.md',
        '',
      ].join('\n'),
      'docs/tree.md': [
        '<!-- structure -->',
        '- TASK-1',
        '  - TASK-2',
        '',
        '  - TASK-3',
        '    - TASK-4',
        '',
      ].join('\n'),
      'docs/tasks/TASK-1.md': taskFile({
        id: 'TASK-1', name: 'Root shell', role: 'skeleton', status: 'done', blocked_by: [], tdd: true,
      }),
      'docs/tasks/TASK-2.md': taskFile({
        id: 'TASK-2', name: 'Parser', role: 'feature', status: 'done', blocked_by: [], tdd: true,
      }),
      'docs/tasks/TASK-3.md': taskFile({
        id: 'TASK-3', name: 'Store', role: 'skeleton', status: 'reviewed', blocked_by: ['TASK-2'], tdd: true,
      }),
      'docs/tasks/TASK-4.md': taskFile({
        id: 'TASK-4', name: 'Query', role: 'feature', status: 'sketch', blocked_by: [],
        tdd: false, tdd_skip_reason: 'thin IO wrapper',
      }),
      '.grovespec/review/tree.verify.yaml': [
        'target: docs/tree.md',
        'target_type: tree',
        'round: 1',
        'max_rounds: 5',
        'consecutive_passes: 1',
        'status: passed',
        'approved_by: pending',
        'rounds:',
        '  - n: 1',
        '    outcome: pass',
        'open_issues: []',
        'adjudications: []',
        '',
      ].join('\n'),
      // Pre-0.13 record: findings graded by `severity` — still readable.
      '.grovespec/review/TASK-3.verify.yaml': [
        'target_type: spec',
        'status: passed',
        'open_issues:',
        '  - severity: should-fix',
        '    where: spec',
        '    what: missing edge case',
        '',
      ].join('\n'),
      '.grovespec/review/TASK-3.review.yaml': [
        'target_type: result',
        'round: 2',
        'max_rounds: 5',
        'consecutive_passes: 0',
        'status: in-progress',
        'open_issues:',
        '  - category: normal-use-bug',
        '    where: store.ts',
        '    what: race on write',
        'adjudications:',
        '  - issue: naming nit',
        '    verdict: dropped',
        '    reason: nitpick',
        '',
      ].join('\n'),
      '.grovespec/review/TASK-2.review.yaml': ['target_type: result', 'status: escalated', ''].join('\n'),
      'docs/overview/brief.md': '---\nname: Fixture\n---\n\n## Direction\nx\n',
      'docs/conventions.md': '## Glossary\nx\n',
      'docs/ref/a.md': 'frozen spec\n',
      'docs/ref/sub/b.md': 'frozen spec part\n',
    });
  });

  it('resolves config with custom + default paths and the language', async () => {
    const res = await grovespecStatusService.getStatus(root);
    expect(res.config.language).toBe('ko');
    expect(res.config.paths.brief).toBe('docs/overview/brief.md');
    expect(res.config.paths.tree).toBe('docs/tree.md');
    expect(res.config.paths.tasks).toBe('docs/tasks/');
    expect(res.config.paths.review).toBe('.grovespec/review/');
  });

  it('builds the merged tree in document order', async () => {
    const res = await grovespecStatusService.getStatus(root);
    expect(res.tree).toHaveLength(1);
    const rootNode = res.tree[0];
    expect(rootNode.id).toBe('TASK-1');
    expect(rootNode.name).toBe('Root shell');
    expect(rootNode.role).toBe('skeleton');
    expect(rootNode.status).toBe('done');
    expect(rootNode.filePath).toBe('docs/tasks/TASK-1.md');
    expect(rootNode.children.map((c) => c.id)).toEqual(['TASK-2', 'TASK-3']);
    const task3 = rootNode.children[1];
    expect(task3.blockedBy).toEqual(['TASK-2']);
    expect(task3.children.map((c) => c.id)).toEqual(['TASK-4']);
    const task4 = task3.children[0];
    expect(task4.tdd).toBe(false);
    expect(task4.tddSkipReason).toBe('thin IO wrapper');
  });

  it('derives counts, progress, actionable and the confirm gate', async () => {
    const res = await grovespecStatusService.getStatus(root);
    expect(res.derived.statusCounts).toEqual({
      sketch: 1, draft: 0, approved: 0, implemented: 0, reviewed: 1, fixed: 0, done: 2,
    });
    expect(res.derived.progress).toEqual({ done: 2, total: 4 });
    expect(res.derived.nodeCount).toBe(4);
    expect(res.derived.maxDepth).toBe(3);
    // TASK-3: parent done + blocked_by [TASK-2 done] + reviewed ≠ done → the only actionable
    expect(res.derived.actionableIds).toEqual(['TASK-3']);
    // TASK-3 is reviewed but its review cycle still has an open issue → fix,
    // not the human confirm gate (Story BS-15).
    expect(res.derived.confirmGateIds).toEqual([]);
    expect(res.derived.fixNeededIds).toEqual(['TASK-3']);
    expect(res.derived.escalated).toEqual([{ nodeId: 'TASK-2', kind: 'review' }]);
  });

  it('maps the three review filename kinds and carries cycle fields (no rounds[])', async () => {
    const res = await grovespecStatusService.getStatus(root);
    expect(res.reviews).toHaveLength(4);
    const treeVerify = res.reviews.find((r) => r.kind === 'tree-verify');
    expect(treeVerify).toMatchObject({
      // approvedBy verbatim — the sealed-but-undecided state the tree gate
      // pill splits on (upstream gate-binding model, 2026-08).
      nodeId: 'tree', round: 1, maxRounds: 5, consecutivePasses: 1, status: 'passed', approvedBy: 'pending',
    });
    expect(treeVerify && 'rounds' in treeVerify).toBe(false);
    const verify = res.reviews.find((r) => r.nodeId === 'TASK-3' && r.kind === 'verify');
    expect(verify?.status).toBe('passed');
    // Legacy pre-0.13 grading (`severity`) still carries through verbatim.
    expect(verify?.openIssues).toEqual([{ severity: 'should-fix', where: 'spec', what: 'missing edge case' }]);
    const review = res.reviews.find((r) => r.nodeId === 'TASK-3' && r.kind === 'review');
    // 0.13+ classification (`category`) is the field new records write.
    expect(review?.openIssues).toEqual([{ category: 'normal-use-bug', where: 'store.ts', what: 'race on write' }]);
    expect(review?.adjudications).toEqual([{ issue: 'naming nit', verdict: 'dropped', reason: 'nitpick' }]);
  });

  it('indexes spec docs and reports no parseErrors', async () => {
    const res = await grovespecStatusService.getStatus(root);
    expect(res.specDocs.brief).toEqual({ exists: true, path: 'docs/overview/brief.md' });
    expect(res.specDocs.conventions).toEqual({ exists: true, path: 'docs/conventions.md' });
    expect(res.specDocs.tree).toEqual({ exists: true, path: 'docs/tree.md' });
    expect(res.specDocs.ref).toEqual({ exists: true, path: 'docs/ref/', fileCount: 2 });
    expect(res.specDocs.findings.exists).toBe(false);
    expect(res.specDocs.restructuring.exists).toBe(false);
    expect(res.specDocs.taskFileCount).toBe(4);
    expect(res.parseErrors).toBeUndefined();
  });
});

describe('grovespecStatusService — malformed inputs degrade, never throw (Task 6.3)', () => {
  it('(a) keeps an out-of-enum status verbatim as an OPAQUE state — no parseError (additive tolerance), excluded from rollups', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n  - TASK-2\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'skeleton', status: 'done', blocked_by: [], tdd: true }),
      'docs/tasks/TASK-2.md': taskFile({ id: 'TASK-2', name: 'Legacy', role: 'feature', status: 'in-progress', blocked_by: [], tdd: true }),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.tree[0].children[0].status).toBe('in-progress');
    // FORMATS.md "The format version": a new enum value may appear within the
    // same format — an unknown enum string is never reported as an error.
    expect(errorsBySource(res, 'task')).toHaveLength(0);
    const counted = Object.values(res.derived.statusCounts).reduce((a, b) => a + b, 0);
    expect(counted).toBe(1); // in-progress not counted — the gap IS the signal
    // parent done but own status outside the enum → conservatively not actionable
    expect(res.derived.actionableIds).toEqual([]);
  });

  it('(b) falls back to name = id on broken or missing frontmatter', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n  - TASK-2\n  - TASK-3\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'skeleton', status: 'done', blocked_by: [], tdd: true }),
      'docs/tasks/TASK-2.md': '---\nid: [broken\n---\n\nbody\n',
      'docs/tasks/TASK-3.md': '## Overview\nno frontmatter at all\n',
    });
    const res = await grovespecStatusService.getStatus(root);
    const [task2, task3] = res.tree[0].children;
    expect(task2.name).toBe('TASK-2');
    expect(task2.status).toBeUndefined();
    expect(task2.filePath).toBe('docs/tasks/TASK-2.md');
    expect(task3.name).toBe('TASK-3');
    expect(errorsBySource(res, 'task')).toHaveLength(2);
  });

  it('(c) surfaces tree-only and task-only ids as consistency errors', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n  - TASK-9\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'skeleton', status: 'done', blocked_by: [], tdd: true }),
      'docs/tasks/TASK-5.md': taskFile({ id: 'TASK-5', name: 'Orphan', role: 'feature', status: 'draft', blocked_by: [], tdd: true }),
    });
    const res = await grovespecStatusService.getStatus(root);
    const treeOnly = res.tree[0].children[0];
    expect(treeOnly.id).toBe('TASK-9');
    expect(treeOnly.name).toBe('TASK-9');
    expect(treeOnly.filePath).toBeUndefined();
    expect(res.derived.nodeCount).toBe(2); // TASK-5 is not attached
    const consistency = errorsBySource(res, 'consistency');
    expect(consistency.some((e) => e.file === 'docs/tasks/TASK-9.md')).toBe(true);
    expect(consistency.some((e) => e.file === 'docs/tasks/TASK-5.md')).toBe(true);
  });

  it('(d) detects a circular blocked_by once and keeps both sides non-actionable', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n  - TASK-2\n  - TASK-3\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'skeleton', status: 'done', blocked_by: [], tdd: true }),
      'docs/tasks/TASK-2.md': taskFile({ id: 'TASK-2', name: 'A', role: 'feature', status: 'approved', blocked_by: ['TASK-3'], tdd: true }),
      'docs/tasks/TASK-3.md': taskFile({ id: 'TASK-3', name: 'B', role: 'feature', status: 'approved', blocked_by: ['TASK-2'], tdd: true }),
    });
    const res = await grovespecStatusService.getStatus(root);
    const cycles = errorsBySource(res, 'consistency').filter((e) => e.message.includes('circular'));
    expect(cycles).toHaveLength(1);
    expect(cycles[0].message).toContain('TASK-2');
    expect(cycles[0].message).toContain('TASK-3');
    expect(res.derived.actionableIds).toEqual([]);
  });

  it('(e) treats a dangling blocked_by as unresolved (not actionable)', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n  - TASK-2\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'skeleton', status: 'done', blocked_by: [], tdd: true }),
      'docs/tasks/TASK-2.md': taskFile({ id: 'TASK-2', name: 'A', role: 'feature', status: 'approved', blocked_by: ['TASK-99'], tdd: true }),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.derived.actionableIds).toEqual([]);
    expect(
      errorsBySource(res, 'consistency').some((e) => e.message.includes("unknown id 'TASK-99'")),
    ).toBe(true);
  });

  it('(f) absent config falls back to defaults silently; broken config surfaces a parseError', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'feature', status: 'done', blocked_by: [], tdd: true }),
    });
    const absent = await grovespecStatusService.getStatus(root);
    expect(absent.config.paths.tree).toBe('docs/tree.md');
    expect(absent.derived.nodeCount).toBe(1);
    expect(absent.parseErrors).toBeUndefined(); // absence is not breakage

    await writeFiles({ '.grovespec/config.yaml': 'paths: [unclosed\n' });
    const broken = await grovespecStatusService.getStatus(root);
    expect(broken.config.paths.tree).toBe('docs/tree.md');
    expect(broken.derived.nodeCount).toBe(1); // full response still stands on defaults
    expect(errorsBySource(broken, 'config')).toHaveLength(1);
  });

  it('(g) absent tree.md yields an empty forest with exists:false and no parseErrors', async () => {
    await writeFiles({
      '.grovespec/config.yaml': 'version: 1\n',
      'docs/tasks/.gitkeep': '',
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.tree).toEqual([]);
    expect(res.specDocs.tree.exists).toBe(false);
    expect(res.derived).toMatchObject({ nodeCount: 0, maxDepth: 0, progress: { done: 0, total: 0 } });
    expect(res.parseErrors).toBeUndefined(); // absence is exists:false — parseErrors are for broken files
  });

  it('(h) keeps a multi-root forest whole and does not report it — the tree format sets no single root', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n- TASK-2\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'A', role: 'feature', status: 'done', blocked_by: [], tdd: true }),
      'docs/tasks/TASK-2.md': taskFile({ id: 'TASK-2', name: 'B', role: 'feature', status: 'done', blocked_by: [], tdd: true }),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.tree.map((n) => n.id)).toEqual(['TASK-1', 'TASK-2']); // no node loss
    expect(res.derived.nodeCount).toBe(2);
    expect(errorsBySource(res, 'tree')).toEqual([]);
  });

  it('(i) falls back per-key on root-escaping config paths, keeping valid custom keys', async () => {
    await writeFiles({
      '.grovespec/config.yaml': [
        'paths:',
        '  tree: ../outside-tree.md',
        '  tasks: /abs/outside/',
        '  brief: custom/brief.md',
        '',
      ].join('\n'),
      'docs/tree.md': '- TASK-1\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'feature', status: 'done', blocked_by: [], tdd: true }),
      'custom/brief.md': '---\nname: X\n---\n',
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.config.paths.tree).toBe('docs/tree.md'); // escaped → contract default
    expect(res.config.paths.tasks).toBe('docs/tasks/'); // escaped → contract default
    expect(res.config.paths.brief).toBe('custom/brief.md'); // valid custom kept
    expect(res.specDocs.brief.exists).toBe(true);
    expect(res.derived.nodeCount).toBe(1); // default tree/tasks paths still used
    const configErrors = errorsBySource(res, 'config');
    expect(configErrors).toHaveLength(2);
    expect(configErrors.some((e) => e.message.includes('paths.tree'))).toBe(true);
    expect(configErrors.some((e) => e.message.includes('paths.tasks'))).toBe(true);
  });

  it('places misaligned indents best-effort, keeps first duplicate, and surfaces each', async () => {
    await writeFiles({
      'docs/tree.md': [
        '- TASK-1',
        '   - TASK-2', // 3 spaces — odd indent → depth 1 best-effort
        '      - TASK-3', // 6 spaces — jumps 2 levels past TASK-2 → clamped to child of TASK-2
        '- TASK-1', // duplicate — first occurrence kept
        '',
      ].join('\n'),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.tree).toHaveLength(1);
    expect(res.tree[0].children.map((n) => n.id)).toEqual(['TASK-2']);
    expect(res.tree[0].children[0].children.map((n) => n.id)).toEqual(['TASK-3']);
    expect(res.derived.nodeCount).toBe(3);
    expect(res.derived.maxDepth).toBe(3);
    expect(errorsBySource(res, 'tree')).toHaveLength(3); // misaligned + jump + duplicate
  });

  it('skips out-of-contract review filenames and unparseable review state', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'feature', status: 'done', blocked_by: [], tdd: true }),
      '.grovespec/review/TASK-6.yaml': 'target_type: spec\nstatus: passed\n', // legacy filename
      '.grovespec/review/TASK-1.verify.yaml': 'status: [broken\n',
      '.grovespec/review/TASK-1.review.yaml': '- a\n- list\n', // not a mapping
      '.grovespec/review/tree.verify.yaml': 'target_type: tree\nstatus: passed\n',
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.reviews).toHaveLength(1);
    expect(res.reviews[0]).toMatchObject({ nodeId: 'tree', kind: 'tree-verify', status: 'passed' });
    expect(errorsBySource(res, 'review')).toHaveLength(3);
  });

  it('(j) reads the tree with the runtime grammar: `-TASK-5` is an item, a non-TASK line is reported and ignored', async () => {
    await writeFiles({
      'docs/tree.md': [
        '# heading comment — skipped silently',
        '- TASK-1',
        '  -TASK-5', // no space after the dash — valid upstream (treeRows)
        '  - 메모라인', // not a TASK-N id — not an item; validate rejects it
        '',
      ].join('\n'),
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'skeleton', status: 'done', blocked_by: [], tdd: true }),
      'docs/tasks/TASK-5.md': taskFile({ id: 'TASK-5', name: 'Tight', role: 'feature', status: 'draft', blocked_by: [], tdd: true }),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.tree[0].children.map((n) => n.id)).toEqual(['TASK-5']);
    expect(res.derived.nodeCount).toBe(2);
    const treeErrors = errorsBySource(res, 'tree');
    expect(treeErrors).toHaveLength(1);
    expect(treeErrors[0].message).toContain('메모라인');
  });

  it('(k) blocked_by follows the raw-line contract: bare token reads, non-TASK tokens drop, block-style reads empty', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n  - TASK-2\n  - TASK-3\n  - TASK-4\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'skeleton', status: 'done', blocked_by: [], tdd: true }),
      // Bare unbracketed token — upstream reads it as one dependency.
      'docs/tasks/TASK-2.md': `---\nid: TASK-2\nname: Bare\nrole: feature\nstatus: approved\nblocked_by: TASK-3\ntdd: true\n---\n\n## Overview\nfixture\n`,
      // Non-TASK token — "simply not a dependency"; reported, node NOT blocked.
      'docs/tasks/TASK-3.md': `---\nid: TASK-3\nname: Odd\nrole: feature\nstatus: approved\nblocked_by: [OTHER-9]\ntdd: true\n---\n\n## Overview\nfixture\n`,
      // Block-style list — the runtime reads the same-line value only: no deps.
      'docs/tasks/TASK-4.md': `---\nid: TASK-4\nname: Block\nrole: feature\nstatus: approved\nblocked_by:\n  - TASK-3\ntdd: true\n---\n\n## Overview\nfixture\n`,
    });
    const res = await grovespecStatusService.getStatus(root);
    const children = res.tree[0].children;
    expect(children.find((n) => n.id === 'TASK-2')?.blockedBy).toEqual(['TASK-3']);
    expect(children.find((n) => n.id === 'TASK-3')?.blockedBy).toEqual([]);
    expect(children.find((n) => n.id === 'TASK-4')?.blockedBy).toEqual([]);
    // TASK-2 blocked by non-done TASK-3; TASK-3/TASK-4 unblocked per the runtime.
    expect(res.derived.actionableIds).toEqual(['TASK-3', 'TASK-4']);
    const taskErrors = errorsBySource(res, 'task');
    expect(taskErrors.some((e) => e.message.includes("'OTHER-9'"))).toBe(true);
    expect(taskErrors.some((e) => e.message.includes('block-style'))).toBe(true);
  });

  it('(l) parses origin: mapped and drops any other origin word silently (additive tolerance)', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n  - TASK-2\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'skeleton', status: 'done', blocked_by: [], tdd: true, origin: 'mapped' }),
      'docs/tasks/TASK-2.md': taskFile({ id: 'TASK-2', name: 'A', role: 'feature', status: 'done', blocked_by: [], tdd: true, origin: 'imported' }),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.tree[0].origin).toBe('mapped');
    expect(res.tree[0].children[0].origin).toBeUndefined();
    expect(errorsBySource(res, 'task')).toHaveLength(0);
  });

  it('adopts the filename id when frontmatter id differs', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-7', name: 'Mismatch', role: 'feature', status: 'done', blocked_by: [], tdd: true }),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.tree[0].id).toBe('TASK-1');
    expect(res.tree[0].name).toBe('Mismatch'); // other fields still merge
    expect(errorsBySource(res, 'task').some((e) => e.message.includes("'TASK-7'"))).toBe(true);
  });
});

describe('grovespecStatusService — format-version gate (FORMATS.md "The format version", GroveSpec 0.26.0)', () => {
  const contentFixture = {
    'docs/tree.md': '- TASK-1\n',
    'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'feature', status: 'done', blocked_by: [], tdd: true }),
    'docs/brief.md': '---\nname: Fixture\n---\n\n## Direction\nx\n',
  };

  it('version: 1 (with an inline comment) → supported, contents parsed', async () => {
    await writeFiles({ ...contentFixture, '.grovespec/config.yaml': 'version: 1  # the format this runtime reads\n' });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.formatVersion).toEqual({ state: 'supported', declared: '1' });
    expect(res.derived.nodeCount).toBe(1);
  });

  it('no config.yaml at all → supported with declared null (pre-init: nothing claims the formats)', async () => {
    await writeFiles(contentFixture);
    const res = await grovespecStatusService.getStatus(root);
    expect(res.formatVersion).toEqual({ state: 'supported', declared: null });
    expect(res.derived.nodeCount).toBe(1);
  });

  it('no version: line → pre-versioning: read as format 1, contents parsed, no gate parseError', async () => {
    await writeFiles({ ...contentFixture, '.grovespec/config.yaml': 'language: ko\n' });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.formatVersion).toEqual({ state: 'pre-versioning', declared: null });
    expect(res.derived.nodeCount).toBe(1);
    expect(res.parseErrors).toBeUndefined();
  });

  it('a format no reader here reads → mismatch: skeleton, contents NOT parsed, refusal named', async () => {
    // Formats 1 (GroveSpec 0.x) and 2 (GroveSpec 1.0) each have a reader; 3 has none.
    await writeFiles({ ...contentFixture, '.grovespec/config.yaml': 'version: 3\n' });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.formatVersion).toEqual({ state: 'mismatch', declared: '3' });
    expect(res.format).toBeUndefined();
    expect(res.tree).toEqual([]);
    expect(res.derived.nodeCount).toBe(0);
    expect(res.specDocs.tree.exists).toBe(false); // never stat'd — bytes were not read
    const refusal = errorsBySource(res, 'config').find((e) => e.message.includes("format version '3'"));
    expect(refusal?.message).toContain('reads formats 1 and 2');
  });

  it("a quoted '\"1\"' is a mismatch — the raw-spelling compare is the runtime's own", async () => {
    await writeFiles({ ...contentFixture, '.grovespec/config.yaml': 'version: "1"\n' });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.formatVersion?.state).toBe('mismatch');
    expect(res.formatVersion?.declared).toBe('"1"');
  });

  it('top-level version: declared twice → ambiguous: refused without picking one', async () => {
    await writeFiles({ ...contentFixture, '.grovespec/config.yaml': 'version: 1\nlanguage: ko\nversion: 2\n' });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.formatVersion).toEqual({ state: 'ambiguous', declared: null });
    expect(res.tree).toEqual([]);
    expect(errorsBySource(res, 'config').some((e) => e.message.includes('more than once'))).toBe(true);
  });

  it('an INDENTED version key is not a top-level declaration — the gate ignores it', async () => {
    await writeFiles({
      ...contentFixture,
      '.grovespec/config.yaml': 'version: 1\nreview:\n  version: 9\n',
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.formatVersion).toEqual({ state: 'supported', declared: '1' });
    expect(res.derived.nodeCount).toBe(1);
  });

  it('the gate reads the RAW text: it still refuses when the YAML itself does not parse', async () => {
    await writeFiles({ ...contentFixture, '.grovespec/config.yaml': 'version: 3\npaths: [unclosed\n' });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.formatVersion?.state).toBe('mismatch');
    expect(res.formatVersion?.declared).toBe('3');
    expect(res.tree).toEqual([]);
  });
});

describe('grovespecStatusService — project shapes (Task 6.4)', () => {
  it('brownfield all-done: no actionable nodes, 100% progress, backlog docs indexed', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n  - TASK-2\n  - TASK-3\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'skeleton', status: 'done', blocked_by: [], tdd: true }),
      'docs/tasks/TASK-2.md': taskFile({ id: 'TASK-2', name: 'A', role: 'feature', status: 'done', blocked_by: [], tdd: true }),
      'docs/tasks/TASK-3.md': taskFile({ id: 'TASK-3', name: 'B', role: 'feature', status: 'done', blocked_by: ['TASK-2'], tdd: true }),
      'docs/findings.md': '## Bugs\n- [ ] x\n',
      'docs/restructuring.md': '- [ ] y\n',
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.derived.actionableIds).toEqual([]);
    expect(res.derived.confirmGateIds).toEqual([]);
    expect(res.derived.progress).toEqual({ done: 3, total: 3 });
    expect(res.specDocs.findings).toEqual({ exists: true, path: 'docs/findings.md', openItemCount: 1 });
    expect(res.specDocs.restructuring).toEqual({ exists: true, path: 'docs/restructuring.md', openItemCount: 1 });
    expect(res.parseErrors).toBeUndefined();
  });

  it('backlog openItemCount counts only unchecked boxes — a fully ticked file parks nothing', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'feature', status: 'done', blocked_by: [], tdd: true }),
      'docs/findings.md': '## Bugs\n- [x] fixed already\n- [ ] still open\n  - [ ] indented open\n- note line\n',
      'docs/restructuring.md': '- [x] all done\n',
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.specDocs.findings.openItemCount).toBe(2);
    expect(res.specDocs.restructuring).toEqual({ exists: true, path: 'docs/restructuring.md', openItemCount: 0 });
  });

  it('greenfield all-sketch: only the root is actionable; tree-verify cycle carried', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n  - TASK-2\n  - TASK-3\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'skeleton', status: 'sketch', blocked_by: [], tdd: true }),
      'docs/tasks/TASK-2.md': taskFile({ id: 'TASK-2', name: 'A', role: 'feature', status: 'sketch', blocked_by: [], tdd: true }),
      'docs/tasks/TASK-3.md': taskFile({ id: 'TASK-3', name: 'B', role: 'feature', status: 'sketch', blocked_by: [], tdd: true }),
      '.grovespec/review/tree.verify.yaml': 'target_type: tree\nround: 1\nstatus: in-progress\n',
    });
    const res = await grovespecStatusService.getStatus(root);
    // root: no parent + no blocks + sketch ≠ done → actionable; children wait on the non-done parent
    expect(res.derived.actionableIds).toEqual(['TASK-1']);
    expect(res.derived.statusCounts.sketch).toBe(3);
    expect(res.reviews).toHaveLength(1);
    expect(res.reviews[0]).toMatchObject({ kind: 'tree-verify', status: 'in-progress', round: 1 });
    expect(res.parseErrors).toBeUndefined();
  });
});

describe('grovespecStatusService — reviewed split: confirm gate vs fix (Story BS-15)', () => {
  /** Root done + one `reviewed` child, plus whatever review cycles a case needs. */
  async function reviewedFixture(reviewFiles: Record<string, string>): Promise<void> {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n  - TASK-2\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'skeleton', status: 'done', blocked_by: [], tdd: true }),
      'docs/tasks/TASK-2.md': taskFile({ id: 'TASK-2', name: 'Auth parser', role: 'feature', status: 'reviewed', blocked_by: [], tdd: true }),
      ...reviewFiles,
    });
  }

  it('(a) reviewed with unresolved review issues → fixNeededIds, not the confirm gate', async () => {
    await reviewedFixture({
      '.grovespec/review/TASK-2.review.yaml': [
        'target_type: result',
        'status: in-progress',
        'open_issues:',
        '  - severity: must-fix',
        '    where: auth.ts',
        '    what: token not refreshed',
        '',
      ].join('\n'),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.derived.fixNeededIds).toEqual(['TASK-2']);
    expect(res.derived.confirmGateIds).toEqual([]);
    expect(res.derived.escalated).toEqual([]);
  });

  it('(b) reviewed with a SEALED passed review (approved_by: pending) → confirm gate, even with listed issues', async () => {
    // upstream humanWaits: passed + pending IS the wait — the issue count is
    // not consulted once the cycle is sealed awaiting the human.
    await reviewedFixture({
      '.grovespec/review/TASK-2.review.yaml': [
        'target_type: result',
        'status: passed',
        'approved_by: pending',
        ...RESULT_SEAL,
        'open_issues:',
        '  - severity: nit',
        '    where: auth.ts',
        '    what: stale comment',
        '',
      ].join('\n'),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.derived.confirmGateIds).toEqual(['TASK-2']);
    expect(res.derived.fixNeededIds).toEqual([]);
  });

  it('(b) a LEGACY passed review (no approved_by) binds nothing — issues route to fix, not confirm', async () => {
    // upstream approvedBy('') !== 'pending' → not waiting → stepFor: open > 0 → fix.
    await reviewedFixture({
      '.grovespec/review/TASK-2.review.yaml': [
        'target_type: result',
        'status: passed',
        'open_issues:',
        '  - severity: nit',
        '    where: auth.ts',
        '    what: stale comment',
        '',
      ].join('\n'),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.derived.confirmGateIds).toEqual([]);
    expect(res.derived.fixNeededIds).toEqual(['TASK-2']);
  });

  it('(b) an issue-free in-progress review, no cycle at all, or a decided cycle → NEITHER bucket (review re-run lane)', async () => {
    // upstream stepFor: a reviewed node whose record is between rounds, absent,
    // or already decided gets ANOTHER review round — machine work, so the node
    // stays only in actionableIds and never reads as "your turn".
    await reviewedFixture({
      '.grovespec/review/TASK-2.review.yaml': ['target_type: result', 'status: in-progress', 'open_issues: []', ''].join('\n'),
    });
    const clean = await grovespecStatusService.getStatus(root);
    expect(clean.derived.confirmGateIds).toEqual([]);
    expect(clean.derived.fixNeededIds).toEqual([]);
    expect(clean.derived.actionableIds).toEqual(['TASK-2']);

    await fs.rm(path.join(root, '.grovespec/review/TASK-2.review.yaml'));
    const bare = await grovespecStatusService.getStatus(root);
    expect(bare.derived.confirmGateIds).toEqual([]);
    expect(bare.derived.fixNeededIds).toEqual([]);
    expect(bare.derived.actionableIds).toEqual(['TASK-2']);

    await writeFiles({
      '.grovespec/review/TASK-2.review.yaml': ['target_type: result', 'status: passed', 'approved_by: human', 'open_issues: []', ''].join('\n'),
    });
    const decided = await grovespecStatusService.getStatus(root);
    expect(decided.derived.confirmGateIds).toEqual([]);
    expect(decided.derived.fixNeededIds).toEqual([]);
  });

  it('(b) a spec `verify` cycle with open issues does not make a reviewed node a fix job', async () => {
    // `reviewed` is the outcome of the code review; verify gates the spec. With
    // no review-kind cycle at all the node is a review re-run, not a gate.
    await reviewedFixture({
      '.grovespec/review/TASK-2.verify.yaml': [
        'target_type: spec',
        'status: in-progress',
        'open_issues:',
        '  - severity: should-fix',
        '    where: spec',
        '    what: missing edge case',
        '',
      ].join('\n'),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.derived.confirmGateIds).toEqual([]);
    expect(res.derived.fixNeededIds).toEqual([]);
    expect(res.derived.actionableIds).toEqual(['TASK-2']);
  });

  it('(c) an escalated cycle of ANY kind wins outright — no double exposure in confirm or fix', async () => {
    // Cross-kind on purpose: the escalation is on `verify` while the `review`
    // cycle carries open issues. A review-kind-only guard would leak this node
    // into fixNeededIds AND escalated at once.
    await reviewedFixture({
      '.grovespec/review/TASK-2.verify.yaml': ['target_type: spec', 'status: escalated', 'round: 5', 'max_rounds: 5', ''].join('\n'),
      '.grovespec/review/TASK-2.review.yaml': [
        'target_type: result',
        'status: in-progress',
        'open_issues:',
        '  - severity: must-fix',
        '    where: auth.ts',
        '    what: token not refreshed',
        '',
      ].join('\n'),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.derived.escalated).toEqual([{ nodeId: 'TASK-2', kind: 'verify' }]);
    expect(res.derived.fixNeededIds).toEqual([]);
    expect(res.derived.confirmGateIds).toEqual([]);
  });

  it('(d) an escalated cycle wins over a CLEAN review too — no confirm-gate double exposure (QA-BS15-3)', async () => {
    // The confirm side of case (c), which case (c) structurally cannot reach:
    // there the review carries issues, so dropping the escalated guard would
    // send the node to fix, never to confirm. With a clean review the node
    // falls through to confirmGateIds instead — exactly what the old
    // status-only filter did (listed in confirm AND escalated at once).
    await reviewedFixture({
      '.grovespec/review/TASK-2.verify.yaml': ['target_type: spec', 'status: escalated', 'round: 5', 'max_rounds: 5', ''].join('\n'),
      '.grovespec/review/TASK-2.review.yaml': ['target_type: result', 'status: passed', 'open_issues: []', ''].join('\n'),
    });
    const crossKind = await grovespecStatusService.getStatus(root);
    expect(crossKind.derived.escalated).toEqual([{ nodeId: 'TASK-2', kind: 'verify' }]);
    expect(crossKind.derived.confirmGateIds).toEqual([]);
    expect(crossKind.derived.fixNeededIds).toEqual([]);

    // Same-kind shape: the code review itself escalated with nothing left open.
    await fs.rm(path.join(root, '.grovespec/review/TASK-2.verify.yaml'));
    await writeFiles({
      '.grovespec/review/TASK-2.review.yaml': ['target_type: result', 'status: escalated', 'open_issues: []', ''].join('\n'),
    });
    const sameKind = await grovespecStatusService.getStatus(root);
    expect(sameKind.derived.escalated).toEqual([{ nodeId: 'TASK-2', kind: 'review' }]);
    expect(sameKind.derived.confirmGateIds).toEqual([]);
    expect(sameKind.derived.fixNeededIds).toEqual([]);
  });

  it('(e) issues written as bare strings still count as unresolved — shape must not decide the split (QA-BS15-2)', async () => {
    // The discriminator deliberately trusts the open-issue COUNT over the status
    // vocabulary; that only holds if the count survives every authored shape.
    await reviewedFixture({
      '.grovespec/review/TASK-2.review.yaml': [
        'target_type: result',
        'status: in-progress',
        'open_issues:',
        '  - token not refreshed',
        '  - missing edge case test',
        '',
      ].join('\n'),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.derived.fixNeededIds).toEqual(['TASK-2']);
    expect(res.derived.confirmGateIds).toEqual([]);
    // The text is kept as free-text so the node detail can still render it.
    const cycle = res.reviews.find((r) => r.nodeId === 'TASK-2' && r.kind === 'review');
    expect(cycle?.openIssues).toEqual([{ what: 'token not refreshed' }, { what: 'missing edge case test' }]);
    // A bare string is a supported shape, not a degrade path — nothing reported.
    expect(errorsBySource(res, 'review')).toEqual([]);
  });

  it('(e) an undestructurable issue entry is still counted, and says why it renders blank', async () => {
    await reviewedFixture({
      '.grovespec/review/TASK-2.review.yaml': [
        'target_type: result',
        'status: in-progress',
        'open_issues:',
        '  - 42',
        '',
      ].join('\n'),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.derived.fixNeededIds).toEqual(['TASK-2']);
    const cycle = res.reviews.find((r) => r.nodeId === 'TASK-2' && r.kind === 'review');
    expect(cycle?.openIssues).toEqual([{}]);
    expect(errorsBySource(res, 'review')).toHaveLength(1);
    expect(errorsBySource(res, 'review')[0].message).toContain('open_issues[0]');
  });
});

describe('grovespecStatusService — registration seam + dispatch (Task 6.5)', () => {
  it('self-registers as the grovespec provider on module load', () => {
    expect(getMethodologyStatusProvider('grovespec')).toBe(grovespecStatusService);
  });

  it('round-trips through buildMethodologyStatus as a grovespec envelope', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'feature', status: 'done', blocked_by: [], tdd: true }),
    });
    const envelope = await buildMethodologyStatus(root, 'grovespec');
    expect(envelope.methodology).toBe('grovespec');
    const status = envelope.status as GrovespecStatusResponse;
    expect(status).toBeTruthy();
    expect(status.tree[0].id).toBe('TASK-1');
    expect(status.derived.progress).toEqual({ done: 1, total: 1 });
    expect(status.config.paths.tree).toBe('docs/tree.md');
    expect(status.specDocs.taskFileCount).toBe(1);
  });
});

describe('grovespecStatusService — gate-binding rollups for the next loop (followups / approvals)', () => {
  /** Root done + one draft child whose verify cycle each case supplies. */
  async function loopFixture(reviewFiles: Record<string, string>): Promise<void> {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n  - TASK-2\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', name: 'Root', role: 'skeleton', status: 'done', blocked_by: [], tdd: true }),
      'docs/tasks/TASK-2.md': taskFile({ id: 'TASK-2', name: 'Store', role: 'feature', status: 'draft', blocked_by: [], tdd: true }),
      ...reviewFiles,
    });
  }

  it('carries the followups list length per cycle and sums it into followupsTotal', async () => {
    await loopFixture({
      '.grovespec/review/TASK-1.review.yaml': [
        'target_type: result',
        'status: passed',
        'approved_by: human',
        'followups:',
        '  - defer: rename the flag',
        '  - defer: split the helper',
        '',
      ].join('\n'),
      '.grovespec/review/TASK-2.verify.yaml': [
        'target_type: spec',
        'status: in-progress',
        'followups:',
        '  - one parked item',
        '',
      ].join('\n'),
    });
    const res = await grovespecStatusService.getStatus(root);
    const review = res.reviews.find((r) => r.nodeId === 'TASK-1' && r.kind === 'review');
    const verify = res.reviews.find((r) => r.nodeId === 'TASK-2' && r.kind === 'verify');
    expect(review?.followupsCount).toBe(2);
    expect(verify?.followupsCount).toBe(1);
    expect(res.derived.followupsTotal).toBe(3);
    expect(res.parseErrors).toBeUndefined();
  });

  it('omits followupsCount when the key is absent or not a list (count stays 0)', async () => {
    await loopFixture({
      '.grovespec/review/TASK-2.verify.yaml': 'target_type: spec\nstatus: in-progress\n',
      '.grovespec/review/TASK-1.review.yaml': [
        'target_type: result',
        'status: passed',
        'approved_by: human',
        'followups: none recorded',
        '',
      ].join('\n'),
    });
    const res = await grovespecStatusService.getStatus(root);
    for (const cycle of res.reviews) {
      expect(cycle.followupsCount).toBeUndefined();
    }
    expect(res.derived.followupsTotal).toBe(0);
  });

  it('pendingApprovals lists passed+pending cycles only — decided and unfinished cycles stay out', async () => {
    await loopFixture({
      // Sealed, nobody decided → pending (the human-only tree gate AND a node gate)
      '.grovespec/review/tree.verify.yaml': ['target_type: tree', 'status: passed', 'approved_by: pending', ...TREE_SEAL, ''].join('\n'),
      '.grovespec/review/TASK-2.verify.yaml': ['target_type: spec', 'status: passed', 'approved_by: pending', ...SPEC_SEAL, ''].join('\n'),
      // Decided (human) / still running / legacy (no approved_by) → not pending
      '.grovespec/review/TASK-1.verify.yaml': 'target_type: spec\nstatus: passed\napproved_by: human\n',
      '.grovespec/review/TASK-1.review.yaml': 'target_type: result\nstatus: passed\n',
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.derived.pendingApprovals).toEqual([
      { nodeId: 'TASK-2', kind: 'verify' },
      { nodeId: 'tree', kind: 'tree-verify' },
    ]);
    expect(res.derived.machineApprovedCount).toBe(0);
  });

  it('an in-progress cycle is not pending even with approved_by: pending sealed on a prior pass', async () => {
    await loopFixture({
      '.grovespec/review/TASK-2.verify.yaml': 'target_type: spec\nstatus: in-progress\napproved_by: pending\n',
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.derived.pendingApprovals).toEqual([]);
  });

  it('counts machine-approved cycles awaiting ratify', async () => {
    await loopFixture({
      '.grovespec/review/TASK-2.verify.yaml': 'target_type: spec\nstatus: passed\napproved_by: machine\n',
      '.grovespec/review/TASK-2.review.yaml': 'target_type: result\nstatus: passed\napproved_by: machine\n',
      '.grovespec/review/TASK-1.verify.yaml': 'target_type: spec\nstatus: passed\napproved_by: human\n',
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.derived.machineApprovedCount).toBe(2);
    expect(res.derived.pendingApprovals).toEqual([]);
  });

  it('always emits the three rollups even with no review directory at all', async () => {
    await loopFixture({});
    const res = await grovespecStatusService.getStatus(root);
    expect(res.derived.pendingApprovals).toEqual([]);
    expect(res.derived.machineApprovedCount).toBe(0);
    expect(res.derived.followupsTotal).toBe(0);
  });

  it('a rotten narrative section costs nothing: contract blocks are salvaged per-block, no parseError', async () => {
    // Wild files carry free-prose sections strict YAML rejects (`- **bold` is
    // an alias error) — the sealed gate must stay visible regardless.
    await loopFixture({
      '.grovespec/review/TASK-2.verify.yaml': [
        'target_type: spec',
        'status: passed',
        'approved_by: pending',
        ...SPEC_SEAL,
        'followups:',
        '  - one parked item',
        'do_not_raise:',
        '  - **「계약」 markdown narrative that breaks strict YAML',
        '  - [unclosed flow',
        '',
      ].join('\n'),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.reviews).toHaveLength(1);
    expect(res.reviews[0]).toMatchObject({
      nodeId: 'TASK-2',
      kind: 'verify',
      status: 'passed',
      approvedBy: 'pending',
      followupsCount: 1,
    });
    expect(res.derived.pendingApprovals).toEqual([{ nodeId: 'TASK-2', kind: 'verify' }]);
    expect(res.parseErrors).toBeUndefined();
  });

  it('a rotten CONTRACT block costs exactly itself: the rest is kept and the drop is reported', async () => {
    await loopFixture({
      '.grovespec/review/TASK-2.verify.yaml': [
        'target_type: spec',
        'status: passed',
        'approved_by: pending',
        'followups:',
        '  - [unclosed inside the consumed block',
        '',
      ].join('\n'),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.reviews).toHaveLength(1);
    expect(res.reviews[0]).toMatchObject({ nodeId: 'TASK-2', status: 'passed', approvedBy: 'pending' });
    expect(res.reviews[0].followupsCount).toBeUndefined();
    const reviewErrors = errorsBySource(res, 'review');
    expect(reviewErrors).toHaveLength(1);
    expect(reviewErrors[0].message).toContain('dropped followups');
  });
});

describe('grovespecStatusService — milestone state (retro records + owed)', () => {
  const git = (...args: string[]) =>
    promisify(execFile)('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
  const commitAll = async (subject: string) => {
    await git('add', '-A');
    await git('commit', '-q', '--allow-empty', '-m', subject);
  };
  const runNext = async () => {
    const script = path.join((await grovespecRuntimeDir('1'))!, '.grovespec', 'bin', 'grovespec.mjs');
    try {
      return await promisify(execFile)(process.execPath, [script, 'next'], { cwd: root });
    } catch (e) {
      return e as { stdout: string; stderr: string };
    }
  };

  beforeEach(async () => {
    await git('init', '-q');
    await writeFiles({
      '.grovespec/config.yaml': 'version: 1\n',
      'docs/tree.md': '- TASK-1\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', status: 'done' }),
    });
    await commitAll('TASK-1: implement');
  });

  it('lists closed milestones in numeric order and leaves git alone until every node is done', async () => {
    await writeFiles({
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', status: 'implemented' }),
      '.grovespec/review/retro-10.md': '---\nanchor: deadbeef\n---\n',
      '.grovespec/review/retro-2.md': '---\nanchor: deadbeef\n---\n',
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.milestone).toEqual({
      records: [
        { n: 2, path: '.grovespec/review/retro-2.md' },
        { n: 10, path: '.grovespec/review/retro-10.md' },
      ],
      owed: false,
      broken: null,
    });
    // retro records are prose, not gate state — never a review-filename parse error
    expect(errorsBySource(res, 'review')).toEqual([]);
  });

  it('owes the retro exactly where the runtime next names it, and clears once the record lands', async () => {
    expect((await grovespecStatusService.getStatus(root)).milestone).toEqual({ records: [], owed: true, broken: null });
    expect((await runNext()).stdout).toContain('next: retro');

    const { stdout: head } = await git('rev-parse', 'HEAD');
    await writeFiles({ '.grovespec/review/retro-1.md': `---\nanchor: ${head.trim()}\n---\n` });
    await commitAll('retro #1: closing look');
    expect((await grovespecStatusService.getStatus(root)).milestone).toEqual({
      records: [{ n: 1, path: '.grovespec/review/retro-1.md' }],
      owed: false,
      broken: null,
    });
    expect((await runNext()).stdout).not.toContain('next: retro');
  });

  it('says an uncomputable owed-state instead of reading it as not owed', async () => {
    await writeFiles({ '.grovespec/review/retro-1.md': '---\nno anchor here\n---\n' });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.milestone?.owed).toBe(false);
    expect(res.milestone?.broken).toMatch(/no readable anchor/);
  });
});

describe('grovespecStatusService — hotfix alignment and work packages (ISSUE-188)', () => {
  const git = (...args: string[]) =>
    promisify(execFile)('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
  const commitAll = async (subject: string) => {
    await git('add', '-A');
    await git('commit', '-q', '--allow-empty', '-m', subject);
  };
  const runNext = async () => {
    const script = path.join((await grovespecRuntimeDir('1'))!, '.grovespec', 'bin', 'grovespec.mjs');
    try {
      return await promisify(execFile)(process.execPath, [script, 'next'], { cwd: root });
    } catch (e) {
      return e as { stdout: string; stderr: string };
    }
  };

  beforeEach(async () => {
    await git('init', '-q');
    await writeFiles({
      '.grovespec/config.yaml': 'version: 1\n',
      'docs/tree.md': '- TASK-1\n  - TASK-2\n  - TASK-3\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', status: 'done' }),
      'docs/tasks/TASK-2.md': taskFile({ id: 'TASK-2', status: 'approved' }),
      'docs/tasks/TASK-3.md': taskFile({ id: 'TASK-3', status: 'approved', blocked_by: '[TASK-2]' }),
    });
    await commitAll('grovespec: adopt');
  });

  it('owes a hotfix exactly where the runtime next routes align, and clears on its align commit', async () => {
    expect((await grovespecStatusService.getStatus(root)).hotfixes).toEqual({ owed: [], broken: null });

    await writeFiles({ 'src/fix.txt': 'fixed\n' });
    await commitAll('hotfix: login crashed on empty password');
    const head = (await git('rev-parse', 'HEAD')).stdout.trim();
    const res = await grovespecStatusService.getStatus(root);
    expect(res.hotfixes).toEqual({
      owed: [{ commit: head, subject: 'hotfix: login crashed on empty password' }],
      broken: null,
    });
    expect((await runNext()).stdout).toContain('next: align');

    await commitAll(`align ${head.slice(0, 7)}: TASK-2 spec catches up`);
    expect((await grovespecStatusService.getStatus(root)).hotfixes).toEqual({ owed: [], broken: null });
    expect((await runNext()).stdout).not.toContain('next: align');
  });

  it('reads the work-package ledger the runtime schedules from, and its problems', async () => {
    expect((await grovespecStatusService.getStatus(root)).packages).toBeUndefined();

    await writeFiles({
      '.grovespec/packages.yaml': [
        'packages:',
        '  - id: WP-1',
        '    model: sonnet',
        '    nodes: TASK-2 TASK-3',
        '    declared: 2026-12-11T00:00:00Z',
        "    dropped: ''",
        "    closed: ''",
        '',
      ].join('\n'),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(res.packages).toEqual({
      path: '.grovespec/packages.yaml',
      problems: [],
      list: [{ id: 'WP-1', model: 'sonnet', nodes: ['TASK-2', 'TASK-3'], open: true }],
    });
    expect((await runNext()).stdout).toContain('next: WP-1 (TASK-2 · TASK-3) → grovespec-package (model: sonnet)');

    await writeFiles({ '.grovespec/packages.yaml': 'nothing here\n' });
    const broken = await grovespecStatusService.getStatus(root);
    expect(broken.packages?.problems).toEqual([expect.stringContaining("no top-level 'packages:' list")]);
    expect(errorsBySource(broken, 'packages')).toHaveLength(1);
    expect((await runNext()).stdout).toContain('fix the package ledger problem');
  });
});

describe('grovespecStatusService — review evidence fields (Story BS-43)', () => {
  const SHA = 'f39dff80960702dab0cfdf19b5d9ebc2f8ea1a20';
  const base = async (files: Record<string, string>) =>
    writeFiles({
      'docs/tree.md': '- TASK-1\n',
      'docs/tasks/TASK-1.md': taskFile({ id: 'TASK-1', status: 'done' }),
      ...files,
    });
  const reviewOf = (res: GrovespecStatusResponse, kind = 'review') =>
    res.reviews.find((r) => r.nodeId === 'TASK-1' && r.kind === kind);

  it('carries reviewed_commit, last_test, the record path and the test log path', async () => {
    await base({
      '.grovespec/review/TASK-1.review.yaml': [
        'target_type: result',
        'status: passed',
        'approved_by: machine',
        `reviewed_commit: ${SHA}`,
        'last_test:',
        '  command: "npm test"',
        '  exit: 0',
        '  when: "2026-09-29T03:44:52.628Z"',
        `  commit: ${SHA}`,
        '',
      ].join('\n'),
      '.grovespec/review/TASK-1.test.log': 'ok\n',
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(reviewOf(res)).toMatchObject({
      reviewedCommit: SHA,
      lastTest: { command: 'npm test', exit: 0, when: '2026-09-29T03:44:52.628Z', commit: SHA },
      recordPath: '.grovespec/review/TASK-1.review.yaml',
      testLogPath: '.grovespec/review/TASK-1.test.log',
    });
    // a log is never mistaken for a review-state file
    expect(errorsBySource(res, 'review')).toEqual([]);
  });

  it('omits what the record lacks: no reviewed_commit, no last_test, no log', async () => {
    await base({ '.grovespec/review/TASK-1.review.yaml': 'target_type: result\nstatus: in-progress\n' });
    const review = reviewOf(await grovespecStatusService.getStatus(root));
    expect(review?.recordPath).toBe('.grovespec/review/TASK-1.review.yaml');
    expect(review).not.toHaveProperty('reviewedCommit');
    expect(review).not.toHaveProperty('lastTest');
    expect(review).not.toHaveProperty('testLogPath');
  });

  it('keeps a digit-only sha verbatim (raw line, not the YAML number) and strips an inline comment', async () => {
    const digits = '1234567890123456789012345678901234567890';
    await base({ '.grovespec/review/TASK-1.review.yaml': `status: passed\nreviewed_commit: ${digits} # pinned\n` });
    expect(reviewOf(await grovespecStatusService.getStatus(root))?.reviewedCommit).toBe(digits);
  });

  it('drops only the malformed last_test field and reports it; an unquoted timestamp turns back into ISO text', async () => {
    await base({
      '.grovespec/review/TASK-1.review.yaml': [
        'status: passed',
        'last_test:',
        '  command: "npm test"',
        '  exit: boom',
        '  when: 2026-09-29T03:44:52.628Z',
        '',
      ].join('\n'),
    });
    const res = await grovespecStatusService.getStatus(root);
    expect(reviewOf(res)?.lastTest).toEqual({ command: 'npm test', when: '2026-09-29T03:44:52.628Z' });
    const errs = errorsBySource(res, 'review');
    expect(errs).toHaveLength(1);
    expect(errs[0].message).toContain('last_test.exit');
    // the existing judgments are untouched by the new fields
    expect(res.derived.confirmGateIds).toEqual([]);
  });

  it('salvages reviewed_commit and last_test from a record strict YAML rejects', async () => {
    await base({
      '.grovespec/review/TASK-1.review.yaml': [
        'status: passed',
        'approved_by: pending',
        `reviewed_commit: ${SHA}`,
        'do_not_raise:',
        '  - **narrative that breaks strict YAML',
        'last_test:',
        '  command: "npm test"',
        '  exit: 1',
        `  commit: ${SHA}`,
        '',
      ].join('\n'),
    });
    const review = reviewOf(await grovespecStatusService.getStatus(root));
    expect(review).toMatchObject({ status: 'passed', reviewedCommit: SHA, lastTest: { command: 'npm test', exit: 1, commit: SHA } });
  });

  it('gives spec (verify) cycles a record path but no commit evidence', async () => {
    await base({
      '.grovespec/review/TASK-1.verify.yaml': `status: passed\nreviewed_commit: ${SHA}\nlast_test:\n  exit: 0\n`,
      '.grovespec/review/TASK-1.test.log': 'ok\n',
    });
    const verify = reviewOf(await grovespecStatusService.getStatus(root), 'verify');
    expect(verify?.recordPath).toBe('.grovespec/review/TASK-1.verify.yaml');
    expect(verify).not.toHaveProperty('reviewedCommit');
    expect(verify).not.toHaveProperty('lastTest');
    expect(verify).not.toHaveProperty('testLogPath');
  });
});
