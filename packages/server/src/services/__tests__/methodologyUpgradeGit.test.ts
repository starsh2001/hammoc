/**
 * Story BS-59 — the upgrade's git writes where another process can hold
 * `.git/index` for a moment (on Windows a status cache opens it after every burst
 * of file changes): each write waits and tries again; a rollback whose
 * `reset --keep` died writing the index is finished; a branch someone else moved
 * meanwhile is never moved; and git's per-file warnings no longer hide the
 * failure itself.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { createWriteGit } from '../gitService.js';
import { commitPaths, gitWords, isHeldIndex, rollBack } from '../methodologyUpgradeGit.js';

vi.mock('../gitService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../gitService.js')>();
  return { ...actual, createWriteGit: vi.fn(actual.createWriteGit) };
});

const run = promisify(execFile);
const TIMEOUT = 60_000;
const SUBJECT = 'chore(grovespec): upgrade';
const MAIN = 'refs/heads/main';

interface Repo {
  root: string;
  git: (...args: string[]) => Promise<string>;
  read: (rel: string) => Promise<string | null>;
}

const made: string[] = [];

async function repo(files: Record<string, string>): Promise<Repo> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-upgrade-git-'));
  made.push(root);
  const git = async (...args: string[]): Promise<string> => (await run('git', args, { cwd: root })).stdout.trim();
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.name', 't');
  await git('config', 'user.email', 't@t');
  await git('config', 'commit.gpgsign', 'false');
  await git('config', 'core.autocrlf', 'false');
  for (const [rel, content] of Object.entries(files)) await fs.writeFile(path.join(root, rel), content);
  await git('add', '-A');
  await git('commit', '-q', '-m', 'start');
  const read = async (rel: string): Promise<string | null> => fs.readFile(path.join(root, rel), 'utf8').catch(() => null);
  return { root, git, read };
}

/** A start commit and the upgrade's commit on top: a changed, b deleted, c added, d renamed to e. */
async function upgraded(): Promise<Repo & { start: string; ours: string }> {
  const r = await repo({ a: 'a1\n', b: 'b1\n', d: 'd1\n' });
  const start = await r.git('rev-parse', 'HEAD');
  await fs.writeFile(path.join(r.root, 'a'), 'a2\n');
  await fs.rm(path.join(r.root, 'b'));
  await fs.writeFile(path.join(r.root, 'c'), 'c2\n');
  await r.git('mv', 'd', 'e');
  await r.git('add', '-A');
  await r.git('commit', '-q', '-m', SUBJECT);
  return { ...r, start, ours: await r.git('rev-parse', 'HEAD') };
}

/** What a `reset --keep` to start that died writing the index leaves: the files already start's, the index and HEAD not. */
async function halfReset(r: Repo & { start: string }): Promise<void> {
  for (const rel of ['a', 'b', 'd']) await fs.writeFile(path.join(r.root, rel), (await r.git('show', `${r.start}:${rel}`)) + '\n');
  for (const rel of ['c', 'e']) await fs.rm(path.join(r.root, rel));
}

/** Another process commits a new file. */
async function someoneCommits(r: Repo): Promise<string> {
  await fs.writeFile(path.join(r.root, 'x'), 'x\n');
  await r.git('add', 'x');
  await r.git('commit', '-q', '-m', 'someone else');
  return r.git('rev-parse', 'HEAD');
}

/** Hold `.git/index.lock` as another git process would, and let it go after `ms`. */
async function holdIndex(root: string, ms: number): Promise<void> {
  const lock = path.join(root, '.git', 'index.lock');
  await fs.writeFile(lock, '');
  setTimeout(() => void fs.rm(lock, { force: true }), ms);
}

interface Failure {
  /** Which git write fails (once). */
  match: (args: string[]) => boolean;
  /** What git or another process did before the failure. */
  meanwhile?: () => Promise<void>;
  message: string;
  fired?: boolean;
}

/** Each failure's first matching git write fails with its message, after its `meanwhile`. */
async function failOnce(...failures: Failure[]): Promise<Failure[]> {
  const actual = await vi.importActual<typeof import('../gitService.js')>('../gitService.js');
  vi.mocked(createWriteGit).mockImplementation((dir: string) => {
    const g = actual.createWriteGit(dir);
    const raw = g.raw.bind(g) as (args: string[]) => Promise<string>;
    (g as unknown as { raw: (args: string[]) => Promise<string> }).raw = async (args: string[]) => {
      const f = failures.find((x) => !x.fired && x.match(args));
      if (f === undefined) return raw(args);
      f.fired = true;
      if (f.meanwhile) await f.meanwhile();
      throw new Error(f.message);
    };
    return g;
  });
  return failures;
}

const keepReset = (args: string[]): boolean => args[0] === 'reset' && args.includes('--keep');
const mixedReset = (args: string[]): boolean => args[0] === 'reset' && !args.includes('--keep') && !args.includes('--');
const WRITE_FAILED = 'fatal: Could not write new index file.';
const HALF = "the working tree already has the upgrade's files as they were at the start — git status shows them as changes";

const lockMessage = (root: string): string => `fatal: Unable to create '${path.join(root, '.git', 'index.lock')}': File exists.`;

afterEach(async () => {
  vi.mocked(createWriteGit).mockReset();
  const actual = await vi.importActual<typeof import('../gitService.js')>('../gitService.js');
  vi.mocked(createWriteGit).mockImplementation(actual.createWriteGit);
  for (const dir of made.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe('the upgrade git steps under a held index (BS-59)', () => {
  it("shows git's failure, not the line-ending warnings printed before it", () => {
    const warnings = Array.from({ length: 30 }, (_, i) => `warning: in the working copy of 'docs/f${i}.md', LF will be replaced by CRLF the next time Git touches it`);
    expect(gitWords(new Error([...warnings, 'fatal: Unable to write new index file'].join('\n')))).toEqual(['fatal: Unable to write new index file']);
    // Nothing but warnings: they are all there is to show.
    expect(gitWords(new Error('warning: only this'))).toEqual(['warning: only this']);
  });

  it("knows git's words for a held index, and not a commit git says it made", () => {
    expect(isHeldIndex(new Error('fatal: Unable to write new index file'))).toBe(true);
    expect(isHeldIndex(new Error('fatal: Could not write new index file.'))).toBe(true);
    expect(isHeldIndex(new Error('fatal: unable to write new_index file'))).toBe(true);
    expect(isHeldIndex(new Error("fatal: Unable to create 'C:/p/.git/index.lock': File exists."))).toBe(true);
    expect(isHeldIndex(new Error("fatal: Unable to create 'C:/p/.git/refs/heads/an-index.lock': File exists."))).toBe(false);
    expect(isHeldIndex(new Error('fatal: repository has been updated, but unable to write\nnew_index file. Check that disk is not full'))).toBe(false);
    expect(isHeldIndex(new Error("error: Entry 'a' not uptodate. Cannot merge."))).toBe(false);
  });

  it('waits for a held index and then commits', async () => {
    const r = await repo({ a: 'a1\n' });
    await fs.writeFile(path.join(r.root, 'n'), 'n\n');
    await holdIndex(r.root, 800);
    const commit = await commitPaths(r.root, ['n'], 'migrate: a step');
    expect(commit.sha).toBe(await r.git('rev-parse', 'HEAD'));
    expect(await r.git('log', '-1', '--format=%s')).toBe('migrate: a step');
    expect(await r.git('status', '--porcelain')).toBe('');
  }, TIMEOUT);

  it('finishes a rollback whose reset died writing the index after it had rewritten the files', async () => {
    const r = await upgraded();
    const [keep] = await failOnce({ match: keepReset, meanwhile: () => halfReset(r), message: WRITE_FAILED });
    const answer = await rollBack(r.root, r.start, MAIN, [{ sha: r.ours, subject: SUBJECT }], [], { lines: ['refused'] });
    expect(keep.fired).toBe(true);
    expect(answer).toMatchObject({ rollback: 'done', start: r.start, lines: ['refused'] });
    expect(await r.git('rev-parse', 'HEAD')).toBe(r.start);
    expect(await r.git('status', '--porcelain')).toBe('');
    expect([await r.read('a'), await r.read('b'), await r.read('c'), await r.read('d'), await r.read('e')]).toEqual(['a1\n', 'b1\n', null, 'd1\n', null]);
  }, TIMEOUT);

  it('keeps an edit made before a rollback that had to wait for the lock — reset --keep still refuses it', async () => {
    const r = await upgraded();
    await fs.writeFile(path.join(r.root, 'a'), 'edited by someone\n');
    await holdIndex(r.root, 800);
    const answer = await rollBack(r.root, r.start, MAIN, [{ sha: r.ours, subject: SUBJECT }], [], { lines: ['refused'] });
    expect(answer.rollback).toBe('failed');
    expect(answer.lines.join('\n')).toMatch(/not uptodate/);
    expect(await r.read('a')).toBe('edited by someone\n');
    expect(await r.git('rev-parse', 'HEAD')).toBe(r.ours);
  }, TIMEOUT);

  it('never drops a commit another process made while the rollback waited for the lock', async () => {
    const r = await upgraded();
    let theirs = '';
    await failOnce({ match: keepReset, meanwhile: async () => { theirs = await someoneCommits(r); }, message: lockMessage(r.root) });
    const answer = await rollBack(r.root, r.start, MAIN, [{ sha: r.ours, subject: SUBJECT }], [], { lines: ['refused'] });
    expect(answer).toMatchObject({ rollback: 'failed', start: r.start });
    expect(answer.lines).toEqual(['refused', `HEAD moved to ${theirs} during the upgrade — not undone; the upgrade started at ${r.start}`]);
    expect(await r.git('rev-parse', 'HEAD')).toBe(theirs);
    expect(await r.read('x')).toBe('x\n');
    expect(await r.read('a')).toBe('a2\n');
  }, TIMEOUT);

  it('says what a reset that died half-way left when someone committed before it could be finished', async () => {
    const r = await upgraded();
    let theirs = '';
    await failOnce({ match: keepReset, meanwhile: async () => { await halfReset(r); theirs = await someoneCommits(r); }, message: WRITE_FAILED });
    const answer = await rollBack(r.root, r.start, MAIN, [{ sha: r.ours, subject: SUBJECT }], [], { lines: ['refused'] });
    expect(answer.rollback).toBe('failed');
    expect(answer.lines).toEqual([
      'refused',
      `HEAD moved to ${theirs} during the upgrade — not undone; the upgrade started at ${r.start}`,
      HALF,
    ]);
    expect(await r.git('rev-parse', 'HEAD')).toBe(theirs);
  }, TIMEOUT);

  it("does not undo when someone else's commit landed between the upgrade's commits", async () => {
    const r = await upgraded();
    const theirs = await someoneCommits(r);
    await fs.writeFile(path.join(r.root, 'm'), 'm\n');
    const second = await commitPaths(r.root, ['m'], 'migrate: a step');
    const answer = await rollBack(r.root, r.start, MAIN, [{ sha: r.ours, subject: SUBJECT }, second], [], { lines: ['refused'] });
    expect(answer.rollback).toBe('failed');
    expect(answer.lines).toEqual(['refused', `another commit landed between the upgrade's commits — not undone; the upgrade started at ${r.start}`]);
    expect(await r.git('rev-parse', 'HEAD')).toBe(second.sha);
    expect(await r.git('rev-list', '--count', `${r.start}..HEAD`)).toBe('3');
    expect(theirs).not.toBe(second.sha);
  }, TIMEOUT);

  it('does not undo when HEAD left the branch the upgrade began on', async () => {
    const r = await upgraded();
    await r.git('switch', '-q', '-c', 'topic');
    const answer = await rollBack(r.root, r.start, MAIN, [{ sha: r.ours, subject: SUBJECT }], [], { lines: ['refused'] });
    expect(answer.lines).toEqual(['refused', `HEAD left ${MAIN} during the upgrade — not undone; the upgrade started at ${r.start}`]);
    expect([await r.git('rev-parse', 'main'), await r.git('rev-parse', 'topic')]).toEqual([r.ours, r.ours]);
  }, TIMEOUT);

  it('tries the finishing reset again while the index is held', async () => {
    const r = await upgraded();
    const fired = await failOnce(
      { match: keepReset, meanwhile: () => halfReset(r), message: WRITE_FAILED },
      { match: mixedReset, message: lockMessage(r.root) },
    );
    const answer = await rollBack(r.root, r.start, MAIN, [{ sha: r.ours, subject: SUBJECT }], [], { lines: ['refused'] });
    expect(fired.map((f) => f.fired)).toEqual([true, true]);
    expect(answer).toMatchObject({ rollback: 'done', start: r.start });
    expect(await r.git('rev-parse', 'HEAD')).toBe(r.start);
    expect(await r.git('status', '--porcelain')).toBe('');
  }, TIMEOUT);

  it('stops trying the finishing reset once someone else has committed', async () => {
    const r = await upgraded();
    let theirs = '';
    await failOnce(
      { match: keepReset, meanwhile: () => halfReset(r), message: WRITE_FAILED },
      { match: mixedReset, meanwhile: async () => { theirs = await someoneCommits(r); }, message: lockMessage(r.root) },
    );
    const answer = await rollBack(r.root, r.start, MAIN, [{ sha: r.ours, subject: SUBJECT }], [], { lines: ['refused'] });
    expect(answer.lines).toEqual(['refused', `HEAD moved to ${theirs} during the upgrade — not undone; the upgrade started at ${r.start}`, HALF]);
    expect(await r.git('rev-parse', 'HEAD')).toBe(theirs);
  }, TIMEOUT);
});
