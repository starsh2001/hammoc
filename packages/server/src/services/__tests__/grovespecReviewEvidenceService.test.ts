/**
 * Story BS-43: grovespecReviewEvidenceService — on-demand review evidence over a
 * REAL temporary git repository per test (the verdicts come from the bundled
 * runtime's git helpers, so a mocked git would test nothing). Each fixture is a
 * GroveSpec project whose TASK-1 was implemented, reviewed and pinned the way
 * the runtime records it; tests then move history/tree and read the answer.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { grovespecReviewEvidenceService } from '../grovespecReviewEvidenceService.js';

let tmp: string;
/** Repository root. */
let repo: string;
/** Project root — equals `repo` except in the nested-project case. */
let root: string;

const run = promisify(execFile);
const git = async (...args: string[]) =>
  (await run('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args])).stdout.trim();

async function write(files: Record<string, string>, base = root): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(base, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf-8');
  }
}

async function commitAll(subject: string): Promise<string> {
  await git('add', '-A');
  await git('commit', '-q', '--allow-empty', '-m', subject);
  return git('rev-parse', 'HEAD');
}

const task = (status: string) => `---\nid: TASK-1\nstatus: ${status}\n---\n\n## Contract\nx\n`;

function record(fields: { status?: string; rc?: string; lastTest?: Record<string, string | number> }): string {
  const lines = ['target: docs/tasks/TASK-1.md', 'target_type: result', `status: ${fields.status ?? 'passed'}`, 'approved_by: machine'];
  if (fields.rc !== undefined) lines.push(`reviewed_commit: ${fields.rc}`);
  if (fields.lastTest) {
    lines.push('last_test:');
    for (const [k, v] of Object.entries(fields.lastTest)) lines.push(`  ${k}: ${typeof v === 'string' && k !== 'commit' ? JSON.stringify(v) : v}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The common history: init → `TASK-1: implement` (src + task file) → review
 * record pinned at that commit with a green test on it → `review TASK-1:` commit.
 * Returns the reviewed commit.
 */
async function reviewedFixture(opts: { lastTest?: boolean; log?: boolean } = {}): Promise<string> {
  await write({ '.grovespec/config.yaml': 'version: 1\n', 'docs/tree.md': '- TASK-1\n', 'docs/tasks/TASK-1.md': task('approved') });
  await commitAll('init: grovespec');
  await write({ 'src/a.ts': 'export const a = 1;\n', 'docs/tasks/TASK-1.md': task('implemented') });
  const rc = await commitAll('TASK-1: implement');
  await write({
    'docs/tasks/TASK-1.md': task('reviewed'),
    '.grovespec/review/TASK-1.review.yaml': record({
      rc,
      ...(opts.lastTest !== false && { lastTest: { command: 'npm test', exit: 0, when: '2026-10-12T00:00:00.000Z', commit: rc } }),
    }),
    ...(opts.log !== false && { '.grovespec/review/TASK-1.test.log': 'all green\n' }),
  });
  await commitAll('review TASK-1: pass');
  return rc;
}

const evidence = (nodeId = 'TASK-1') => grovespecReviewEvidenceService.getEvidence(root, nodeId);

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'grovespec-evidence-'));
  repo = tmp;
  root = tmp;
  await git('init', '-q');
});

afterEach(async () => {
  delete process.env.GROVESPEC_GIT;
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('grovespecReviewEvidenceService — target and scope', () => {
  it('resolves the sealed target, the TASK-1 commits and their files, and the gate commit after it', async () => {
    const rc = await reviewedFixture();
    const head = await git('rev-parse', 'HEAD');
    const ev = await evidence();
    expect(ev.reason).toBeNull();
    expect(ev.previousCycleSeal).toBe(false);
    expect(ev.target).toMatchObject({ commit: rc, subject: 'TASK-1: implement' });
    expect(ev.target?.authoredAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(ev.scope?.commits).toEqual([{ commit: rc, subject: 'TASK-1: implement' }]);
    // review-dir files are never the subject; the task file stays in the scope
    expect(ev.scope?.files).toEqual([
      { repoPath: 'docs/tasks/TASK-1.md', path: 'docs/tasks/TASK-1.md' },
      { repoPath: 'src/a.ts', path: 'src/a.ts' },
    ]);
    // the review commit rewrote the task file's status — gate state, not a change to report
    expect(ev.current).toEqual({ commitsSince: 1, dirty: false, changedFiles: [] });
    expect(ev.head).toBe(head);
    expect(ev.test).toEqual({
      lastTest: { command: 'npm test', exit: 0, when: '2026-10-12T00:00:00.000Z', commit: rc },
      logPath: '.grovespec/review/TASK-1.test.log',
      versusTarget: 'same',
      versusHead: 'different',
    });
  });

  it('treats the node\'s own Change Log file like its task file (GroveSpec 0.28.0)', async () => {
    await write({ '.grovespec/config.yaml': 'version: 1\n', 'docs/tree.md': '- TASK-1\n', 'docs/tasks/TASK-1.md': task('approved') });
    await commitAll('init: grovespec');
    await write({
      'src/a.ts': 'export const a = 1;\n',
      'docs/tasks/TASK-1.md': task('implemented'),
      'docs/tasks/changelog/TASK-1.md': '# TASK-1 · Change Log\n\n- 2026-11-08 — built.\n',
    });
    const rc = await commitAll('TASK-1: implement');
    await write({
      'docs/tasks/TASK-1.md': task('reviewed'),
      'docs/tasks/changelog/TASK-1.md': '# TASK-1 · Change Log\n\n- 2026-11-08 — built.\n- 2026-11-08 — reviewed clean.\n',
      '.grovespec/review/TASK-1.review.yaml': record({ rc }),
    });
    await commitAll('review TASK-1: pass');
    const ev = await evidence();
    expect(ev.scope?.files).toContainEqual({ repoPath: 'docs/tasks/changelog/TASK-1.md', path: 'docs/tasks/changelog/TASK-1.md' });
    expect(ev.current).toEqual({ commitsSince: 1, dirty: false, changedFiles: [] });
  });

  it('a hotfix an align commit tied to the node joins its scope; an untied one does not (GroveSpec 0.29.0)', async () => {
    await write({ '.grovespec/config.yaml': 'version: 1\n', 'docs/tree.md': '- TASK-1\n', 'docs/tasks/TASK-1.md': task('approved') });
    await commitAll('init: grovespec');
    await write({ 'src/a.ts': 'export const a = 1;\n', 'docs/tasks/TASK-1.md': task('done') });
    await commitAll('TASK-1: implement');
    await write({ 'src/hot.ts': 'export const hot = 1;\n' });
    const tied = await commitAll('hotfix: demo crash');
    await write({ 'src/other.ts': 'export const other = 1;\n' });
    const untied = await commitAll('hotfix: unrelated');
    await write({ 'docs/tasks/changelog/TASK-1.md': '# TASK-1 · Change Log\n\n- hotfix aligned.\n' });
    await commitAll(`align ${tied.slice(0, 7)}: TASK-1 catches up`);
    await write({ 'docs/tasks/TASK-1.md': task('implemented') });
    const rc = await commitAll('TASK-1: rework');
    await write({ '.grovespec/review/TASK-1.review.yaml': record({ rc }) });
    await commitAll('review TASK-1: pass');
    await write({ 'src/hot.ts': 'export const hot = 2;\n', 'src/other.ts': 'export const other = 2;\n' });
    await commitAll('hand edit');
    const ev = await evidence();
    expect(ev.scope?.commits.map((c) => c.commit)).toContain(tied);
    expect(ev.scope?.commits.map((c) => c.commit)).not.toContain(untied);
    expect(ev.current?.changedFiles).toEqual([{ repoPath: 'src/hot.ts', path: 'src/hot.ts' }]);
  });

  it('an open work package\'s member task files are gate state, not "changed" (GroveSpec 0.30.0)', async () => {
    const member = `---\nid: TASK-2\nstatus: approved\n---\n\n## Contract\ny\n`;
    const ledger = (closed: string) =>
      `packages:\n  - id: WP-1\n    model: 'opus'\n    nodes: TASK-1 TASK-2\n    declared: 2026-12-11T00:00:00.000Z\n    dropped: ''\n    closed: ${closed}\n`;
    await write({
      '.grovespec/config.yaml': 'version: 1\n', 'docs/tree.md': '- TASK-1\n- TASK-2\n',
      'docs/tasks/TASK-1.md': task('approved'), 'docs/tasks/TASK-2.md': member,
      '.grovespec/packages.yaml': ledger("''"),
    });
    await commitAll('init: grovespec');
    await write({ 'src/a.ts': 'export const a = 1;\n', 'docs/tasks/TASK-1.md': task('implemented'), 'docs/tasks/TASK-2.md': member.replace('approved', 'implemented') });
    const rc = await commitAll('TASK-1: implement');
    await write({ 'docs/tasks/TASK-2.md': member.replace('approved', 'done'), '.grovespec/review/TASK-1.review.yaml': record({ rc }) });
    await commitAll('approve TASK-2: taken');
    expect((await evidence()).current?.changedFiles).toEqual([]);
    // Once the package closes, the other member's file is an ordinary changed file again.
    await write({ '.grovespec/packages.yaml': ledger('2026-12-11T01:00:00.000Z') });
    await commitAll('package closed');
    expect((await evidence()).current?.changedFiles).toEqual([{ repoPath: 'docs/tasks/TASK-2.md', path: 'docs/tasks/TASK-2.md' }]);
  });

  it('reports a committed change to a task file after the review', async () => {
    await reviewedFixture();
    await write({ 'src/a.ts': 'export const a = 2;\n' });
    await commitAll('hand edit');
    const ev = await evidence();
    expect(ev.current).toEqual({ commitsSince: 2, dirty: false, changedFiles: [{ repoPath: 'src/a.ts', path: 'src/a.ts' }] });
  });

  it('counts unrelated commits without calling any task file changed', async () => {
    await reviewedFixture();
    await write({ 'README.md': 'hi\n' });
    await commitAll('docs: readme');
    const ev = await evidence();
    expect(ev.current).toEqual({ commitsSince: 2, dirty: false, changedFiles: [] });
  });

  it('reports an uncommitted change to a task file; a dirty review record alone is not "dirty"', async () => {
    await reviewedFixture();
    await write({ '.grovespec/review/TASK-1.test.log': 'rerun\n' });
    expect((await evidence()).current?.dirty).toBe(false);
    await write({ 'src/a.ts': 'export const a = 3;\n' });
    const ev = await evidence();
    expect(ev.current).toMatchObject({ dirty: true, changedFiles: [{ repoPath: 'src/a.ts', path: 'src/a.ts' }] });
  });

  it('a different TASK commit changing the same file counts as changed, with no attribution', async () => {
    await reviewedFixture();
    await write({ 'src/a.ts': 'export const a = 4;\n' });
    await commitAll('TASK-2: reuse a');
    const ev = await evidence();
    expect(ev.current?.changedFiles).toEqual([{ repoPath: 'src/a.ts', path: 'src/a.ts' }]);
    expect(JSON.stringify(ev.current)).not.toContain('TASK-2');
  });

  it('with no TASK-1 commits the scope is empty while later commits are still counted', async () => {
    await write({ '.grovespec/config.yaml': 'version: 1\n', 'docs/tasks/TASK-1.md': task('reviewed'), 'src/a.ts': 'a\n' });
    const rc = await commitAll('init: everything at once');
    await write({ '.grovespec/review/TASK-1.review.yaml': record({ rc }) });
    await commitAll('review TASK-1: pass');
    await write({ 'src/a.ts': 'b\n' });
    await commitAll('hand edit');
    const ev = await evidence();
    expect(ev.reason).toBeNull();
    expect(ev.scope).toEqual({ commits: [], files: [] });
    expect(ev.current).toEqual({ commitsSince: 2, dirty: false, changedFiles: [] });
  });

  it('a nested project names files project-relative and leaves parent-repo paths without one', async () => {
    root = path.join(tmp, 'app');
    await write({ '.grovespec/config.yaml': 'version: 1\n', 'docs/tasks/TASK-1.md': task('approved') });
    await commitAll('init: nested');
    await write({ 'src/a.ts': 'a\n' });
    await write({ 'shared/util.ts': 'u\n' }, tmp);
    const rc = await commitAll('TASK-1: implement across the monorepo');
    await write({ '.grovespec/review/TASK-1.review.yaml': record({ rc }) });
    await commitAll('review TASK-1: pass');
    const ev = await evidence();
    expect(ev.reason).toBeNull();
    expect(ev.scope?.files).toEqual([
      { repoPath: 'app/src/a.ts', path: 'src/a.ts' },
      { repoPath: 'shared/util.ts', path: null },
    ]);
  });
});

describe('grovespecReviewEvidenceService — refusals stop at the first failing check', () => {
  it('no record file → no-record, and no test section', async () => {
    await write({ '.grovespec/config.yaml': 'version: 1\n' });
    await commitAll('init: empty');
    expect(await evidence()).toMatchObject({ reason: 'no-record', test: null });
  });

  it('a malformed node id is refused before anything is read', async () => {
    expect((await evidence('../etc')).reason).toBe('invalid-node');
  });

  it('a record without reviewed_commit → no-reviewed-commit; the test record is still shown, without a target comparison', async () => {
    await write({ '.grovespec/config.yaml': 'version: 1\n', 'docs/tasks/TASK-1.md': task('implemented') });
    const head = await commitAll('TASK-1: implement');
    await write({ '.grovespec/review/TASK-1.review.yaml': record({ status: 'in-progress', lastTest: { command: 'npm test', exit: 0, commit: head } }) });
    const ev = await evidence();
    expect(ev.reason).toBe('no-reviewed-commit');
    expect(ev.target).toBeUndefined();
    expect(ev.previousCycleSeal).toBe(false);
    expect(ev.test).toMatchObject({ versusTarget: 'no-target', versusHead: 'same' });
  });

  it('a short sha is not canonical — the test is not compared to it, and still compares against HEAD', async () => {
    const rc = await reviewedFixture();
    await write({ '.grovespec/review/TASK-1.review.yaml': record({ rc: rc.slice(0, 7), lastTest: { exit: 0, commit: rc } }) });
    const ev = await evidence();
    expect(ev.reason).toBe('not-canonical');
    expect(ev.scope).toBeUndefined();
    expect(ev.current).toBeUndefined();
    // RU-04.1 #36: the same commit read as "a different version" than the short target
    expect(ev.test).toMatchObject({ versusTarget: 'target-unresolved', versusHead: 'different' });
  });

  it.each(['HEAD', 'branch'])('a moving name (%s) as the target is not compared to the run on that commit', async (kind) => {
    await reviewedFixture();
    const head = await git('rev-parse', 'HEAD');
    const name = kind === 'HEAD' ? 'HEAD' : await git('rev-parse', '--abbrev-ref', 'HEAD');
    await write({ '.grovespec/review/TASK-1.review.yaml': record({ rc: name, lastTest: { exit: 0, commit: head } }) });
    const ev = await evidence();
    expect(ev.reason).toBe('not-canonical');
    expect(ev.test).toMatchObject({ versusTarget: 'target-unresolved', versusHead: 'same' });
  });

  it('an unknown full sha → not-found', async () => {
    await reviewedFixture();
    await write({ '.grovespec/review/TASK-1.review.yaml': record({ rc: 'deadbeef'.repeat(5) }) });
    expect((await evidence()).reason).toBe('not-found');
  });

  it('a run recorded on the same unknown sha is neither "same" as the unfound target nor comparable to HEAD', async () => {
    await reviewedFixture();
    const unknown = 'deadbeef'.repeat(5);
    await write({ '.grovespec/review/TASK-1.review.yaml': record({ rc: unknown, lastTest: { exit: 0, commit: unknown } }) });
    const ev = await evidence();
    expect(ev.reason).toBe('not-found');
    // RU-04.1 #36 (verify5 D): string equality said "same" next to "cannot find the target"
    expect(ev.test).toMatchObject({ versusTarget: 'target-unresolved', versusHead: 'run-unresolved' });
  });

  it('a commit from another branch → not-ancestor', async () => {
    await reviewedFixture();
    await git('checkout', '-q', '-b', 'side');
    await write({ 'side.txt': 's\n' });
    const sideCommit = await commitAll('side work');
    await git('checkout', '-q', '-');
    await write({ '.grovespec/review/TASK-1.review.yaml': record({ rc: sideCommit }) });
    expect((await evidence()).reason).toBe('not-ancestor');
  });

  it('a shallow clone is refused', async () => {
    await reviewedFixture();
    const clone = path.join(tmp, 'shallow');
    await run('git', ['clone', '-q', '--depth', '1', `file://${repo.replace(/\\/g, '/')}`, clone]);
    root = clone;
    expect((await evidence()).reason).toBe('shallow');
  });

  it('a folder git says is no repository → not-repo', async () => {
    await fs.rm(path.join(tmp, '.git'), { recursive: true, force: true });
    await write({ '.grovespec/config.yaml': 'version: 1\n', '.grovespec/review/TASK-1.review.yaml': record({ rc: 'a'.repeat(40) }) });
    const ev = await evidence();
    expect(ev.reason).toBe('not-repo');
    expect(ev.head).toBeNull();
  });

  it('a git binary that cannot run → git-unavailable, and HEAD is unknown', async () => {
    await reviewedFixture();
    process.env.GROVESPEC_GIT = path.join(tmp, 'no-such-git');
    const ev = await evidence();
    expect(ev.reason).toBe('git-unavailable');
    expect(ev.head).toBeNull();
    expect(ev.test?.versusHead).toBeNull();
  });
});

describe('grovespecReviewEvidenceService — test record comparisons', () => {
  it('a non-zero exit is carried verbatim', async () => {
    const rc = await reviewedFixture();
    await write({ '.grovespec/review/TASK-1.review.yaml': record({ rc, lastTest: { command: 'npm test', exit: 1, commit: rc } }) });
    expect((await evidence()).test?.lastTest?.exit).toBe(1);
  });

  it('a log without last_test → only the log path, no comparisons', async () => {
    await reviewedFixture({ lastTest: false });
    expect((await evidence()).test).toEqual({ logPath: '.grovespec/review/TASK-1.test.log', versusTarget: null, versusHead: null });
  });

  it('neither last_test nor a log → an empty test record', async () => {
    await reviewedFixture({ lastTest: false, log: false });
    expect((await evidence()).test).toEqual({ versusTarget: null, versusHead: null });
  });

  it('a run on another version than the reviewed one → different', async () => {
    const rc = await reviewedFixture();
    const head = await git('rev-parse', 'HEAD');
    await write({ '.grovespec/review/TASK-1.review.yaml': record({ rc, lastTest: { exit: 0, commit: head } }) });
    expect((await evidence()).test).toMatchObject({ versusTarget: 'different', versusHead: 'same' });
  });

  it('a run recorded as a short sha of the reviewed commit (= HEAD) is compared to neither side', async () => {
    const rc = await reviewedFixture();
    await git('reset', '-q', '--hard', rc);
    await write({ '.grovespec/review/TASK-1.review.yaml': record({ rc, lastTest: { exit: 0, commit: JSON.stringify(rc.slice(0, 7)) } }) });
    const ev = await evidence();
    expect(ev.reason).toBeNull();
    expect(ev.head).toBe(rc);
    // RU-04.1 verify5 신규-A: both read "different" for the very same commit
    expect(ev.test).toMatchObject({ versusTarget: 'run-unresolved', versusHead: 'run-unresolved' });
  });

  it('a short run commit without any target is still not compared to HEAD', async () => {
    await write({ '.grovespec/config.yaml': 'version: 1\n', 'docs/tasks/TASK-1.md': task('implemented') });
    const head = await commitAll('TASK-1: implement');
    await write({ '.grovespec/review/TASK-1.review.yaml': record({ status: 'in-progress', lastTest: { exit: 0, commit: JSON.stringify(head.slice(0, 7)) } }) });
    const ev = await evidence();
    expect(ev.reason).toBe('no-reviewed-commit');
    expect(ev.test).toMatchObject({ versusTarget: 'no-target', versusHead: 'run-unresolved' });
  });

  it('a canonical run on an older commit than both sides is still "different"', async () => {
    const rc = await reviewedFixture();
    const init = await git('rev-parse', `${rc}~1`);
    await write({ '.grovespec/review/TASK-1.review.yaml': record({ rc, lastTest: { exit: 0, commit: init } }) });
    expect((await evidence()).test).toMatchObject({ versusTarget: 'different', versusHead: 'different' });
  });

  it('a run without its commit recorded → no-run-commit', async () => {
    const rc = await reviewedFixture();
    await write({ '.grovespec/review/TASK-1.review.yaml': record({ rc, lastTest: { exit: 0 } }) });
    expect((await evidence()).test).toMatchObject({ versusTarget: 'no-run-commit', versusHead: null });
  });

  it('after a reopen the in-progress cycle still holds the previous seal — flagged, and the new run is not compared to it', async () => {
    const rc = await reviewedFixture();
    await write({ 'src/a.ts': 'export const a = 5;\n' });
    const head = await commitAll('TASK-1: fix after reopen');
    await write({ '.grovespec/review/TASK-1.review.yaml': record({ status: 'in-progress', rc, lastTest: { exit: 0, commit: head } }) });
    const ev = await evidence();
    expect(ev.previousCycleSeal).toBe(true);
    expect(ev.reason).toBeNull();
    expect(ev.target?.commit).toBe(rc);
    expect(ev.test).toMatchObject({ versusTarget: 'unsealed', versusHead: 'same' });
  });
});
