/**
 * Review evidence for a GroveSpec 1.0 (format 2) work package: the reviewed
 * cycle is the package's — its members' `SPEC-N:` commits after its
 * `start WP-N:` commit, plus the hotfixes an alignment tied to a member — read
 * over a real repository the bundled 1.0 runtime drove through start, test and
 * pin.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { grovespecReviewEvidenceService } from '../grovespecReviewEvidenceService.js';
import { runtimeStatusCacheV2 } from '../grovespecStatusV2.js';
import { planPackage, resultRecord, v2Project, type V2Project } from './grovespecV2Fixture.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'grovespec-evidence-v2-'));
});

afterEach(async () => {
  runtimeStatusCacheV2.forget(root);
  await fs.rm(root, { recursive: true, force: true });
});

/**
 * WP-1 (SPEC-2) started, built, tested and pinned at its build commit; a commit
 * outside the package lands in between, and the review's own commit after.
 * `before` runs between the start and the build (a hotfix, say).
 */
async function reviewedPackage(p: V2Project, before?: () => Promise<void>): Promise<{ start: string; rc: string }> {
  await p.gs('package', 'add', 'opus', 'SPEC-2');
  await planPackage(p, 'WP-1', 'the totals row');
  await p.commitAll('plan #2: one package');
  expect((await p.gs('package', 'start', 'WP-1')).code).toBe(0);
  const start = await p.commitAll('start WP-1: the totals row');
  await before?.();
  await p.write({ 'src/total.js': 'module.exports = (rows) => rows.reduce((a, b) => a + b, 0);\n' });
  await p.commitAll('SPEC-2: implement — the totals row');
  await p.write({ 'src/other.js': 'hand edit\n' });
  const rc = await p.commitAll('chore: a commit outside the package');
  expect((await p.gs('test', 'WP-1')).code).toBe(0);
  await p.write({ '.grovespec/review/WP-1.review.yaml': resultRecord('WP-1', ['SPEC-2'], 'passed', rc) });
  expect((await p.gs('pin', 'WP-1')).code).toBe(0);
  await p.commitAll('review WP-1: pass');
  return { start, rc };
}

const evidence = (id = 'WP-1') => grovespecReviewEvidenceService.getEvidence(root, id);

describe('grovespecReviewEvidenceService — format 2 work packages', () => {
  it('reads the package\'s cycle from its start commit to the reviewed commit', async () => {
    const p = await v2Project(root);
    const { start, rc } = await reviewedPackage(p);
    const ev = await evidence();

    expect(ev.reason).toBeNull();
    expect(ev.members).toEqual(['SPEC-2']);
    expect(ev.cycleStatus).toBe('passed');
    expect(ev.start).toEqual({ commit: start, subject: 'start WP-1: the totals row' });
    expect(ev.target).toMatchObject({ commit: rc, subject: 'chore: a commit outside the package' });
    // Only the members' commits — the commit outside the package is not the cycle's.
    expect(ev.scope?.commits.map((c) => c.subject)).toEqual(['SPEC-2: implement — the totals row']);
    expect(ev.scope?.files).toEqual([{ repoPath: 'src/total.js', path: 'src/total.js' }]);
    expect(ev.current).toEqual({ commitsSince: 1, dirty: false, changedFiles: [] });
    expect(ev.test).toMatchObject({ versusTarget: 'same', versusHead: 'different', logPath: '.grovespec/review/WP-1.test.log' });
  });

  it('names a reviewed file changed since, committed or not', async () => {
    const p = await v2Project(root);
    await reviewedPackage(p);
    await p.write({ 'src/total.js': 'module.exports = () => 0;\n' });
    const dirty = await evidence();
    expect(dirty.current).toEqual({ commitsSince: 1, dirty: true, changedFiles: [{ repoPath: 'src/total.js', path: 'src/total.js' }] });
    await p.commitAll('SPEC-2: fix — after the seal');
    expect((await evidence()).current).toEqual({
      commitsSince: 2, dirty: false, changedFiles: [{ repoPath: 'src/total.js', path: 'src/total.js' }],
    });
  });

  it('joins a hotfix an alignment tied to a member', async () => {
    const p = await v2Project(root);
    let hotfix = '';
    await reviewedPackage(p, async () => {
      await p.write({ 'src/hot.js': 'fixed\n' });
      hotfix = await p.commitAll('hotfix: the totals crashed on an empty list');
      await p.write({ 'docs/specs/SPEC-2.md': `${await fs.readFile(path.join(root, 'docs/specs/SPEC-2.md'), 'utf-8')}\n` });
      await p.commitAll(`align ${hotfix.slice(0, 7)}: SPEC-2 says an empty list totals 0`);
    });
    const ev = await evidence();
    expect(ev.scope?.commits.map((c) => c.subject)).toEqual([
      'SPEC-2: implement — the totals row',
      'hotfix: the totals crashed on an empty list',
    ]);
    expect(ev.scope?.files.map((f) => f.repoPath)).toEqual(['src/hot.js', 'src/total.js']);
  });

  it('counts a member commit written as `TASK-N:` (the prefix before the rename), as the runtime does', async () => {
    const p = await v2Project(root);
    await reviewedPackage(p, async () => {
      await p.write({ 'src/old.js': 'the old prefix\n' });
      await p.commitAll('TASK-2: implement — the old prefix');
    });
    const ev = await evidence();
    expect(ev.scope?.commits.map((c) => c.subject)).toEqual([
      'SPEC-2: implement — the totals row',
      'TASK-2: implement — the old prefix',
    ]);
    expect(ev.scope?.files.map((f) => f.repoPath)).toEqual(['src/old.js', 'src/total.js']);
  });

  it('reads a package reviewed before the rename as the runtime does: an align through the old `TASK-N.md` ties its hotfix, and the move is no change', async () => {
    const p = await v2Project(root);
    // `migrate specs` leaves paths.specs named, so the runtime reads the specs while docs/tasks/ still exists.
    await p.write({ '.grovespec/config.yaml': `${await fs.readFile(path.join(root, '.grovespec/config.yaml'), 'utf-8')}paths:\n  specs: docs/specs/\n` });
    await p.commitAll('config: paths.specs');
    await reviewedPackage(p, async () => {
      await p.write({ 'src/hot.js': 'fixed\n' });
      const hotfix = await p.commitAll('hotfix: the totals crashed on an empty list');
      await p.write({ 'docs/tasks/TASK-2.md': '# TASK-2\n' });
      await p.commitAll(`align ${hotfix.slice(0, 7)}: TASK-2 says an empty list totals 0`);
      await p.write({ 'docs/tasks/TASK-2.md': '# TASK-2\n\nimplemented\n', 'src/old.js': 'the old prefix\n' });
      await p.commitAll('TASK-2: implement — the old prefix');
    });
    await fs.rm(path.join(root, 'docs/tasks'), { recursive: true });
    await p.commitAll('migrate: nodes are specs (GroveSpec 1.0)');

    const ev = await evidence();
    expect(ev.scope?.commits.map((c) => c.subject)).toEqual([
      'SPEC-2: implement — the totals row',
      'TASK-2: implement — the old prefix',
      'hotfix: the totals crashed on an empty list',
    ]);
    expect(ev.current?.changedFiles).toEqual([]);
    expect((await p.gs('diff', 'WP-1')).stdout).toContain('src/hot.js');
  });

  it('refuses a node id in a format-2 project, and a package with no start commit', async () => {
    const p = await v2Project(root);
    await reviewedPackage(p);
    expect((await evidence('TASK-2')).reason).toBe('invalid-node');

    await p.gs('package', 'add', 'sonnet', 'SPEC-3');
    const head = await p.commitAll('plan #3: WP-2');
    await p.write({ '.grovespec/review/WP-2.review.yaml': `${resultRecord('WP-2', ['SPEC-3'], 'passed', head)}reviewed_commit: ${head}\n` });
    const ev = await evidence('WP-2');
    expect(ev.members).toEqual(['SPEC-3']);
    expect(ev.reason).toBe('no-start');
    expect(await evidence('WP-9')).toMatchObject({ reason: 'no-record', members: [] });
  });
});
