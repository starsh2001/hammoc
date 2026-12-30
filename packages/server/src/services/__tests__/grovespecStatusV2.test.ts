/**
 * GroveSpec 1.0 (format 2) through the GroveSpec status provider: the project
 * is driven by the bundled 1.0 runtime in a real temporary repository, and the
 * answer is read back the way the dashboard reads it. The runtime's routing
 * (`next`) and package state are its own, shown as they are; the files fill in
 * the tree, the gate records and the version records.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { isGrovespecV2, type GrovespecStatusResponseV2 } from '@hammoc/shared';
import { grovespecStatusService } from '../grovespecStatusService.js';
import { coerceRuntimeStatusV2, porcelainV2Paths, runtimeStatusCacheV2 } from '../grovespecStatusV2.js';
import { grovespecRuntimeDir } from '../../utils/bundledMethodology.js';
import { planPackage, resultRecord, v2Project, type V2Project } from './grovespecV2Fixture.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'grovespec-v2-'));
});

afterEach(async () => {
  runtimeStatusCacheV2.forget(root);
  await fs.rm(root, { recursive: true, force: true });
});

async function statusV2(projectRoot = root): Promise<GrovespecStatusResponseV2> {
  const res = await grovespecStatusService.getStatus(projectRoot);
  if (!isGrovespecV2(res)) throw new Error(`expected a format-2 answer, got format ${String(res.format)}`);
  return res;
}

/** Two packages planned — WP-2 after WP-1 — and committed as the plan. */
async function planned(p: V2Project): Promise<void> {
  await p.gs('package', 'add', 'opus', 'SPEC-2');
  await p.gs('package', 'add', 'sonnet', 'SPEC-3');
  await planPackage(p, 'WP-1', 'the totals row');
  await planPackage(p, 'WP-2', 'the export button', 'WP-1');
  await p.commitAll('plan #2: two packages');
}

describe('grovespecRuntimeDir — the runtime is chosen by the project\'s format', () => {
  it('runs format 1 on the newest 0.x bundle and format 2 on the 1.0 bundle', async () => {
    const one = await grovespecRuntimeDir('1');
    const two = await grovespecRuntimeDir('2');
    expect(path.basename(one!)).toMatch(/^0\./);
    expect(path.basename(two!)).toMatch(/^1\./);
    const version = async (dir: string) => (await fs.readFile(path.join(dir, '.grovespec', 'VERSION'), 'utf-8')).trim();
    expect(await version(one!)).toBe(path.basename(one!));
    expect(await version(two!)).toBe(path.basename(two!));
  });

  it('falls back to the newest bundle for a format no bundle declares', async () => {
    expect(await grovespecRuntimeDir('3')).toBe(await grovespecRuntimeDir('2'));
  });
});

describe('grovespecStatusService — format 2 (GroveSpec 1.0)', () => {
  it('reads the tree, the packages and the runtime\'s next answer from a planned project', async () => {
    const p = await v2Project(root);
    await planned(p);
    const res = await statusV2();

    expect(res.format).toBe('2');
    expect(res.formatVersion).toMatchObject({ state: 'supported', declared: '2' });
    expect(res.config.ask).toBe('auto');
    expect(res.config.paths.packages).toBe('docs/packages/');
    expect(res.tree.map((n) => n.id)).toEqual(['SPEC-1']);
    expect(res.tree[0].children.map((n) => [n.id, n.status])).toEqual([['SPEC-2', 'planned'], ['SPEC-3', 'planned']]);
    expect(res.tree[0].status).toBe('built');
    expect(res.derived).toEqual({
      recordCounts: { planned: 2, 'in-progress': 0, built: 1 },
      progress: { done: 1, total: 3 },
      nodeCount: 3,
      maxDepth: 2,
      driftIds: [],
    });
    expect(res.packages).toEqual([
      expect.objectContaining({
        id: 'WP-1', title: 'the totals row', status: 'planned', model: 'opus', nodes: ['SPEC-2'], after: [],
        works: [{ id: 'W1', title: '<work title>', status: 'Todo' }], filePath: 'docs/packages/WP-1.md',
      }),
      expect.objectContaining({ id: 'WP-2', status: 'planned', model: 'sonnet', nodes: ['SPEC-3'], after: ['WP-1'] }),
    ]);
    expect(res.next).toMatchObject({
      runnable: true, kind: 'package', target: 'WP-1', step: 'start', skill: 'grovespec-package', model: 'opus',
    });
    expect(res.next?.lines[0]).toContain('next: WP-1 start → grovespec-package');
    // The same routing the runtime prints.
    expect((await p.gs('next')).stdout.split('\n')[0]).toBe(res.next?.lines[0]);
    expect(res.reviews).toEqual([expect.objectContaining({ nodeId: 'tree', kind: 'tree-verify', status: 'passed' })]);
    expect(res.specDocs).toMatchObject({
      brief: { exists: true }, conventions: { exists: true }, tree: { exists: true },
      issues: { exists: false, fileCount: 0 }, packages: { exists: true, path: 'docs/packages/' }, taskFileCount: 3,
    });
    expect(res.hotfixes).toEqual({ owed: [], broken: null });
    expect(res.runtimeProblem).toBeUndefined();
    expect(res.parseErrors).toBeUndefined();
  });

  it('follows a package through start, build and its handover to review', async () => {
    const p = await v2Project(root);
    await planned(p);
    expect((await p.gs('package', 'start', 'WP-1')).code).toBe(0);
    await p.commitAll('start WP-1: the totals row');

    const building = await statusV2();
    expect(building.tree[0].children.find((n) => n.id === 'SPEC-2')).toMatchObject({ status: 'in-progress', package: 'WP-1' });
    expect(building.derived.recordCounts).toEqual({ planned: 1, 'in-progress': 1, built: 1 });
    expect(building.packages[0]).toMatchObject({ id: 'WP-1', status: 'open' });
    expect(building.next).toMatchObject({ kind: 'package', target: 'WP-1', step: 'build', skill: 'grovespec-package' });

    await p.write({ 'src/total.js': 'module.exports = (rows) => rows.reduce((a, b) => a + b, 0);\n' });
    const built = await p.commitAll('SPEC-2: implement — the totals row');
    expect((await p.gs('test', 'WP-1')).code).toBe(0);

    const review = await statusV2();
    expect(review.packages[0]).toMatchObject({ id: 'WP-1', status: 'review' });
    expect(review.next).toMatchObject({ kind: 'package', target: 'WP-1', step: 'review', skill: 'grovespec-review' });
    expect(review.reviews.find((c) => c.nodeId === 'WP-1')).toMatchObject({
      kind: 'review',
      status: 'in-progress',
      lastTest: { command: 'node tests/t.js', exit: 0, commit: built },
      testLogPath: '.grovespec/review/WP-1.test.log',
    });
  });

  it('keeps one runtime answer until something it reads changes', async () => {
    const p = await v2Project(root);
    await planned(p);
    const first = await statusV2();
    // Nothing changed: the kept answer, not a second run.
    expect((await statusV2()).next).toBe(first.next);

    // An uncommitted edit, and a second edit to the same changed file.
    await p.write({ 'docs/packages/WP-1.md': (await fs.readFile(path.join(root, 'docs/packages/WP-1.md'), 'utf-8')).replace('# the totals row', '# the totals line') });
    const edited = await statusV2();
    expect(edited.next).not.toBe(first.next);
    expect(edited.packages[0].title).toBe('the totals line');
    await p.write({ 'docs/packages/WP-1.md': (await fs.readFile(path.join(root, 'docs/packages/WP-1.md'), 'utf-8')).replace('# the totals line', '# the sum row') });
    expect((await statusV2()).packages[0].title).toBe('the sum row');

    // The shared worktree state: a step mark is in no tracked file.
    expect((await p.gs('claim', 'WP-1', 'build')).code).toBe(0);
    const claimed = await statusV2();
    expect(claimed.step).toMatchObject({ node: 'WP-1', step: 'build' });
    expect((await p.gs('claim', 'end')).code).toBe(0);
    expect((await statusV2()).step).toBeNull();
  });

  it('reads a project outside git', async () => {
    await v2Project(root, { git: false });
    const res = await statusV2();
    expect(res.derived.nodeCount).toBe(3);
    expect(res.next).not.toBeNull();
    expect(res.runtimeProblem).toBeUndefined();
  });

  it('says why when the runtime refuses the project, and still draws the files', async () => {
    const p = await v2Project(root);
    await p.write({ '.grovespec/config.yaml': 'version: 2\npaths:\n  issues: ../outside/\n' });
    const res = await statusV2();
    expect(res.next).toBeNull();
    expect(res.runtimeProblem).toMatch(/^status --json failed \(.*paths\.issues.*must be a relative path inside the project/);
    expect(res.parseErrors).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'runtime' }),
      expect.objectContaining({ source: 'config' }),
    ]));
    expect(res.derived.nodeCount).toBe(3);
  });

  it('reads the gate and version records the runtime does not print', async () => {
    const p = await v2Project(root);
    await planned(p);
    const head = await p.git('rev-parse', 'HEAD');
    await p.write({
      // A node record is history in format 2: passed over without a word.
      '.grovespec/review/TASK-2.review.yaml': 'target: docs/tasks/TASK-2.md\ntarget_type: result\nstatus: passed\n',
      '.grovespec/review/WP-2.review.yaml': resultRecord('WP-2', ['SPEC-3'], 'in-progress', head),
      '.grovespec/review/notes.yaml': 'x: 1\n',
      '.grovespec/review/release-inhouse-1.md': `---\nkind: inhouse\nname: "0.2.0"\nanchor: ${head}\nprevious: ''\ndate: 2026-11-09T00:00:00Z\n---\n\nchecked\n`,
      '.grovespec/review/release-test-1.md': `---\nkind: test\nname: "0.1.0"\nanchor: ${head}\nprevious: ''\ndate: 2026-11-08T00:00:00Z\n---\n\nchecked\n`,
      '.grovespec/review/release-inhouse-attempt.md': `---\nanchor: ${head}\n---\n\nhanded back\n`,
    });
    const res = await statusV2();
    expect(res.reviews.map((c) => [c.nodeId, c.kind])).toEqual([['WP-2', 'review'], ['tree', 'tree-verify']]);
    expect(res.releases).toEqual([
      { kind: 'test', n: 1, name: '0.1.0', anchor: head, date: '2026-11-08T00:00:00Z', path: '.grovespec/review/release-test-1.md' },
      { kind: 'inhouse', n: 1, name: '0.2.0', anchor: head, date: '2026-11-09T00:00:00Z', path: '.grovespec/review/release-inhouse-1.md' },
    ]);
    expect(res.parseErrors).toEqual([
      expect.objectContaining({ source: 'review', file: '.grovespec/review/notes.yaml' }),
    ]);
  });

  it('counts the issue files the runtime writes', async () => {
    const p = await v2Project(root);
    await p.write({ 'body.txt': 'the total rounds twice\n' });
    const added = await p.gs('issue', 'add', '--type', 'bug', '--source', 'review', '--severity', 'medium', '--body', 'body.txt', 'totals round twice');
    expect(added.code).toBe(0);
    await p.write({ 'docs/issues/README.md': 'not an issue\n' });
    const res = await statusV2();
    expect(res.specDocs.issues).toEqual({ exists: true, path: 'docs/issues/', fileCount: 1 });
    expect(res.backlog.issues).toBe(1);
  });
});

describe('porcelainV2Paths', () => {
  it('names every path a porcelain v2 listing carries, both sides of a rename', () => {
    const listing = [
      '# branch.oid 0123456789abcdef0123456789abcdef01234567',
      '# branch.head main',
      '1 .M N... 100644 100644 100644 aaa bbb src/a file.ts',
      '2 R. N... 100644 100644 100644 aaa bbb R100 docs/new.md',
      'docs/old.md',
      'u UU N... 100644 100644 100644 100644 aaa bbb ccc src/conflict.ts',
      '? notes/untracked.md',
      '! build/ignored.js',
      '',
    ].join('\0');
    expect(porcelainV2Paths(listing)).toEqual({
      head: '0123456789abcdef0123456789abcdef01234567',
      paths: ['src/a file.ts', 'docs/new.md', 'docs/old.md', 'src/conflict.ts', 'notes/untracked.md', 'build/ignored.js'],
    });
  });

  it('has no HEAD in a repository without commits', () => {
    expect(porcelainV2Paths('# branch.oid (initial)\0# branch.head main\0')).toEqual({ head: '(initial)', paths: [] });
  });
});

describe('coerceRuntimeStatusV2', () => {
  const minimal = { protocol: 'grovespec-status/v2', next: { runnable: false, kind: 'nothing', lines: ['nothing runnable'] } };

  it('refuses another protocol, or an answer without next', () => {
    expect(() => coerceRuntimeStatusV2({ ...minimal, protocol: 'grovespec-status/v1' })).toThrow(/protocol 'grovespec-status\/v1'/);
    expect(() => coerceRuntimeStatusV2({ protocol: 'grovespec-status/v2' })).toThrow(/no next answer/);
    expect(() => coerceRuntimeStatusV2([])).toThrow(/JSON object/);
  });

  it('reads a field of the wrong type as empty and drops what it does not know', () => {
    const rt = coerceRuntimeStatusV2({
      ...minimal,
      packages: [{ id: 'WP-1', nodes: 'TASK-1', works: [{ id: 'W1', status: 3 }], extra: true }, 'junk'],
      decisions: 'x',
      backlog: { issues: '4', urgent: 2 },
      retro: { owed: 'yes', n: 2 },
      unknownField: 1,
    });
    expect(rt.packages).toEqual([{ id: 'WP-1', title: '', stage: '', status: '', model: '', nodes: [], after: [], works: [{ id: 'W1', title: '', status: '' }] }]);
    expect(rt.decisions).toEqual([]);
    expect(rt.backlog).toMatchObject({ issues: 0, urgent: 2 });
    expect(rt.retro).toEqual({ owed: false, n: 2, anchor: null, broken: null });
    expect(rt.next).toEqual({ runnable: false, kind: 'nothing', target: null, step: null, skill: null, lines: ['nothing runnable'] });
    expect('unknownField' in rt).toBe(false);
  });
});
