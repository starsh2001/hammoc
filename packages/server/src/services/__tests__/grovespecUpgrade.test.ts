/**
 * Story BS-52 — the GroveSpec upgrade against real repositories and the real
 * bundled runtimes: a format-1 project written with the 0.30.1 bundle moves
 * onto 1.0.4 (runtime swap + GroveSpec's own migrations, each a commit), and
 * every refusal leaves the project exactly as it was.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { bundledVersionDirs } from '../../utils/bundledMethodology.js';
import { grovespecUpgradeOffer, runGrovespecUpgrade, installedGrovespecRuntime } from '../grovespecUpgrade.js';
import { GrovespecUpgradeService } from '../grovespecUpgradeService.js';
import { v2Project } from './grovespecV2Fixture.js';

// The real bundles, unless a test hands one in (an npm install's copy).
vi.mock('../../utils/bundledMethodology.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/bundledMethodology.js')>();
  return { ...actual, bundledVersionDirs: vi.fn(actual.bundledVersionDirs) };
});

const run = promisify(execFile);
const IDLE = { turns: 0, chainItems: 0, runners: 0 };
const TIMEOUT = 120_000;

async function bundle(version: string): Promise<string> {
  const dir = (await bundledVersionDirs('grovespec')).find((d) => path.basename(d) === version);
  if (!dir) throw new Error(`bundle ${version} missing`);
  return dir;
}

async function copyTree(src: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true });
  for (const e of await fs.readdir(src, { withFileTypes: true })) {
    if (e.isDirectory()) await copyTree(path.join(src, e.name), path.join(dest, e.name));
    else await fs.copyFile(path.join(src, e.name), path.join(dest, e.name));
  }
}

const task = (n: number, status: string) =>
  [
    '---', `id: TASK-${n}`, `name: "node ${n}"`, `role: ${n === 1 ? 'skeleton' : 'feature'}`, `status: ${status}`,
    'blocked_by: []', 'refs: []', 'tdd: true', '', '---', '',
    `# TASK-${n} · node ${n}`, '', '> Fixture node.', '',
    '## Overview', 'x', '', '## Requirements', '- x', '', '## Contract', 'Takes x; gives y.', '',
    '## AC', '- x', '', '## Subtasks', '- [ ] x', '', '## Change Log', '- 2026-11-01 — sketched.', '',
  ].join('\n');

interface V1Project {
  root: string;
  git: (...args: string[]) => Promise<string>;
  head: () => Promise<string>;
}

/**
 * A format-1 project as GroveSpec 0.30.1 left it: its runtime and skills (both
 * hosts unless `hosts` says otherwise), `version: 1`, a passed tree gate, three
 * nodes with the given statuses, and one commit.
 */
async function v1Project(root: string, statuses: [string, string, string], hosts: string[] = ['.claude', '.agents']): Promise<V1Project> {
  const src = await bundle('0.30.1');
  await copyTree(path.join(src, '.grovespec'), path.join(root, '.grovespec'));
  for (const host of hosts) await copyTree(path.join(src, host), path.join(root, host));
  const files: Record<string, string> = {
    '.grovespec/config.yaml': 'version: 1\nlanguage: en\nreview:\n  test: "node tests/t.js"\n',
    'docs/tree.md': '- TASK-1\n  - TASK-2\n  - TASK-3\n',
    '.grovespec/review/tree.verify.yaml': 'target: docs/tree.md\ntarget_type: tree\nlevel: standard\nmax_rounds: 5\nround: 1\nstatus: passed\n',
    'docs/brief.md': '---\nname: pk\n---\n\n## Direction\nx\n\n## Scope\nx\n\n## Risks\nx\n',
    'docs/conventions.md': '## Glossary\n\n## Common Rules\n',
    'docs/tasks/TASK-1.md': task(1, statuses[0]),
    'docs/tasks/TASK-2.md': task(2, statuses[1]),
    'docs/tasks/TASK-3.md': task(3, statuses[2]),
    'tests/t.js': 'process.exit(0)\n',
    'notes.txt': 'first\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), content, 'utf-8');
  }
  const git = async (...args: string[]) => (await run('git', ['-C', root, ...args])).stdout.trim();
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.name', 't');
  await git('config', 'user.email', 't@t');
  await git('config', 'commit.gpgsign', 'false');
  await git('config', 'core.autocrlf', 'false');
  await git('add', '-A');
  await git('commit', '-q', '-m', 'plan #1: three nodes');
  return { root, git, head: () => git('rev-parse', 'HEAD') };
}

const exists = async (p: string) => fs.access(p).then(() => true, () => false);
const skillsOf = async (root: string, host: string) =>
  (await fs.readdir(path.join(root, host, 'skills')).catch(() => [] as string[])).filter((n) => n.startsWith('grovespec-')).sort();

describe('GroveSpec upgrade (BS-52)', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'gs-upgrade-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('offers the newest bundle to an older install, and nothing to a current one', async () => {
    await v1Project(root, ['done', 'approved', 'draft']);
    expect(await grovespecUpgradeOffer(root)).toEqual({ from: '0.30.1', to: '1.0.4', migrates: true });
    await fs.writeFile(path.join(root, '.grovespec', 'VERSION'), '1.0.4\n');
    expect(await grovespecUpgradeOffer(root)).toBeUndefined();
    await fs.rm(path.join(root, '.grovespec', 'VERSION'));
    expect(await grovespecUpgradeOffer(root)).toBeUndefined();
  });

  it('moves a format-1 project onto 1.0: runtime swap and the migrations, each its own commit', async () => {
    const p = await v1Project(root, ['done', 'approved', 'draft']);
    const start = await p.head();
    await fs.writeFile(path.join(root, 'notes.txt'), 'edited, not committed\n');

    const result = await runGrovespecUpgrade(root, undefined, IDLE);

    expect(result.upgraded).toBe(true);
    if (!result.upgraded) return;
    expect(result.from).toBe('0.30.1');
    expect(result.to).toBe('1.0.4');
    const subjects = result.commits.map((c) => c.subject);
    expect(subjects[0]).toBe('chore(grovespec): upgrade GroveSpec 0.30.1 -> 1.0.4 (runtime and skills)');
    expect(subjects.slice(1).every((s) => s.startsWith('migrate: '))).toBe(true);
    // 0.x → 1.0 ends with the format-2 stamp, then the nodes become specs (SPEC-N under docs/specs).
    expect(subjects.slice(-2)).toEqual([expect.stringMatching(/format 2/), 'migrate: nodes are specs (GroveSpec 1.0)']);
    // The commits are the branch's, in order, on top of where it was.
    expect((await p.git('log', '--format=%s', `${start}..HEAD`)).split('\n').reverse()).toEqual(subjects);

    expect(await installedGrovespecRuntime(root)).toBe('1.0.4');
    expect(await fs.readFile(path.join(root, '.grovespec', 'config.yaml'), 'utf-8')).toMatch(/^version: 2$/m);
    for (const host of ['.claude', '.agents']) {
      const skills = await skillsOf(root, host);
      expect(skills).toContain('grovespec-release');
      expect(skills).not.toContain('grovespec-grow');
      expect(skills).toHaveLength(9);
    }
    expect(await fs.readFile(path.join(root, 'docs/specs/SPEC-1.md'), 'utf-8')).toMatch(/^status: built$/m);
    expect(await fs.readFile(path.join(root, 'docs/specs/SPEC-2.md'), 'utf-8')).toMatch(/^status: planned$/m);
    expect(await exists(path.join(root, 'docs/tasks'))).toBe(false);
    // The unrelated edit is still the person's, uncommitted; nothing else is left over.
    expect(await p.git('status', '--porcelain')).toBe('M notes.txt');
    // The project now answers the 1.0 runtime.
    const cli = path.join(await bundle('1.0.4'), '.grovespec', 'bin', 'grovespec.mjs');
    const { stdout } = await run(process.execPath, [cli, 'status', '--json'], { cwd: root });
    expect(JSON.parse(stdout).protocol).toBe('grovespec-status/v2');
  }, TIMEOUT);

  it('undoes everything when GroveSpec refuses a migration (a node mid-cycle)', async () => {
    const p = await v1Project(root, ['done', 'implemented', 'draft']);
    const start = await p.head();
    await fs.writeFile(path.join(root, 'notes.txt'), 'edited, not committed\n');
    const before = { claude: await skillsOf(root, '.claude'), agents: await skillsOf(root, '.agents') };

    const result = await runGrovespecUpgrade(root, undefined, IDLE);

    expect(result).toMatchObject({ upgraded: false, reason: 'migration', step: 'packages', rollback: 'done', start, from: '0.30.1', to: '1.0.4' });
    if (result.upgraded) return;
    expect(result.lines.join('\n')).toMatch(/TASK-2 is implemented/);
    expect(await p.head()).toBe(start);
    expect(await installedGrovespecRuntime(root)).toBe('0.30.1');
    expect(await fs.readFile(path.join(root, '.grovespec', 'config.yaml'), 'utf-8')).toMatch(/^version: 1$/m);
    expect(await skillsOf(root, '.claude')).toEqual(before.claude);
    expect(await skillsOf(root, '.agents')).toEqual(before.agents);
    expect(await exists(path.join(root, '.claude', 'skills', 'grovespec-release'))).toBe(false);
    expect(await p.git('status', '--porcelain')).toBe('M notes.txt');
  }, TIMEOUT);

  it('names a refusal over uncommitted edits to the records as such — undone, the edits kept, then through once committed (BS-59)', async () => {
    const p = await v1Project(root, ['done', 'approved', 'draft']);
    const start = await p.head();
    await fs.appendFile(path.join(root, 'docs', 'tree.md'), '\n<!-- a note, not committed -->\n');

    const result = await runGrovespecUpgrade(root, undefined, IDLE);

    // Only the fourth step (`specs`) moves the tree: the steps before it committed, and all of it was undone.
    expect(result).toMatchObject({ upgraded: false, reason: 'dirty-records', step: 'specs', rollback: 'done', start, from: '0.30.1', to: '1.0.4' });
    if (result.upgraded) return;
    expect(result.lines[0]).toMatch(/^uncommitted changes .*the tree.* — commit or set them aside first/);
    expect(result.lines.join('\n')).toMatch(/^\s+M docs\/tree\.md$/m);
    expect(await p.head()).toBe(start);
    expect(await installedGrovespecRuntime(root)).toBe('0.30.1');
    expect(await fs.readFile(path.join(root, 'docs', 'tree.md'), 'utf-8')).toMatch(/a note, not committed/);
    expect(await p.git('status', '--porcelain')).toBe('M docs/tree.md');

    // Committed, the same upgrade goes through.
    await p.git('commit', '-q', '-am', 'tree: a note');
    const again = await runGrovespecUpgrade(root, undefined, IDLE);
    expect(again).toMatchObject({ upgraded: true, from: '0.30.1', to: '1.0.4' });
    if (!again.upgraded) return;
    expect(again.commits.map((c) => c.subject).at(-1)).toBe('migrate: nodes are specs (GroveSpec 1.0)');
  }, TIMEOUT);

  it('refuses while a turn, a chain item or a runner is live — nothing changes', async () => {
    const p = await v1Project(root, ['done', 'approved', 'draft']);
    const start = await p.head();
    const result = await runGrovespecUpgrade(root, undefined, { turns: 1, chainItems: 2, runners: 0 });
    expect(result).toMatchObject({ upgraded: false, reason: 'busy', lines: ['1 turn(s) running', '2 queued chain item(s)'] });
    expect(await p.head()).toBe(start);
    expect(await installedGrovespecRuntime(root)).toBe('0.30.1');
  }, TIMEOUT);

  it('refuses over uncommitted edits to the runtime or the skills, and over staged changes', async () => {
    const p = await v1Project(root, ['done', 'approved', 'draft']);
    await fs.appendFile(path.join(root, '.claude', 'skills', 'grovespec-next', 'SKILL.md'), '\nlocal note\n');
    expect(await runGrovespecUpgrade(root, undefined, IDLE)).toMatchObject({
      upgraded: false,
      reason: 'dirty-runtime',
      lines: ['.claude/skills/grovespec-next/SKILL.md'],
    });
    await p.git('checkout', '--', '.claude');
    await fs.writeFile(path.join(root, 'notes.txt'), 'staged\n');
    await p.git('add', 'notes.txt');
    expect(await runGrovespecUpgrade(root, undefined, IDLE)).toMatchObject({ upgraded: false, reason: 'staged', lines: ['notes.txt'] });
    expect(await installedGrovespecRuntime(root)).toBe('0.30.1');
  }, TIMEOUT);

  it('refuses outside a git repository, and when nothing newer is bundled', async () => {
    const src = await bundle('0.30.1');
    await copyTree(path.join(src, '.grovespec'), path.join(root, '.grovespec'));
    expect(await runGrovespecUpgrade(root, undefined, IDLE)).toMatchObject({ upgraded: false, reason: 'not-a-repository' });
    await fs.writeFile(path.join(root, '.grovespec', 'VERSION'), '1.0.4\n');
    expect(await runGrovespecUpgrade(root, undefined, IDLE)).toMatchObject({ upgraded: false, reason: 'up-to-date' });
    await expect(runGrovespecUpgrade(root, '9.9.9', IDLE)).rejects.toMatchObject({ code: 'NO_METHODOLOGY_VERSION' });
  }, TIMEOUT);

  it('puts the old runtime back when the swap commit is refused (a pre-commit hook)', async () => {
    const p = await v1Project(root, ['done', 'approved', 'draft']);
    const start = await p.head();
    await fs.writeFile(path.join(root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });

    const result = await runGrovespecUpgrade(root, undefined, IDLE);

    expect(result).toMatchObject({ upgraded: false, reason: 'git' });
    expect(await p.head()).toBe(start);
    expect(await installedGrovespecRuntime(root)).toBe('0.30.1');
    expect(await skillsOf(root, '.claude')).toContain('grovespec-grow');
    expect(await exists(path.join(root, '.claude', 'skills', 'grovespec-release'))).toBe(false);
    expect(await p.git('status', '--porcelain')).toBe('');
  }, TIMEOUT);

  it("keeps .grovespec/.gitignore and leaves out the notice files a project left out (npm's bundle has no .gitignore)", async () => {
    const p = await v1Project(root, ['done', 'approved', 'draft']);
    await p.git('rm', '-q', '.grovespec/LICENSE', '.grovespec/NOTICE', '.grovespec/TRADEMARK.md');
    await p.git('commit', '-q', '-m', 'no notice files');
    const ignore = await fs.readFile(path.join(root, '.grovespec', '.gitignore'), 'utf-8');
    // npm drops every .gitignore from a package: an npm-installed Hammoc's bundle carries none.
    const npmDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gs-npm-'));
    const npmBundle = path.join(npmDir, '1.0.4');
    await copyTree(await bundle('1.0.4'), npmBundle);
    await fs.rm(path.join(npmBundle, '.grovespec', '.gitignore'));
    vi.mocked(bundledVersionDirs).mockResolvedValueOnce([npmBundle]);
    try {
      const result = await runGrovespecUpgrade(root, undefined, IDLE);

      expect(result.upgraded).toBe(true);
      if (!result.upgraded) return;
      expect(await fs.readFile(path.join(root, '.grovespec', '.gitignore'), 'utf-8')).toBe(ignore);
      for (const n of ['LICENSE', 'NOTICE', 'TRADEMARK.md']) expect(await exists(path.join(root, '.grovespec', n))).toBe(false);
      expect(await p.git('show', '--name-only', '--format=', result.commits[0].sha)).not.toMatch(/^\.grovespec\/(\.gitignore|LICENSE|NOTICE|TRADEMARK\.md)$/m);
      expect(await installedGrovespecRuntime(root)).toBe('1.0.4');
      expect(await p.git('status', '--porcelain')).toBe('');
    } finally {
      await fs.rm(npmDir, { recursive: true, force: true });
    }
  }, TIMEOUT);

  it('keeps the hosts a project uses: a Codex-only install stays Codex-only', async () => {
    await v1Project(root, ['done', 'approved', 'draft'], ['.agents']);
    const result = await runGrovespecUpgrade(root, undefined, IDLE);
    expect(result.upgraded).toBe(true);
    expect(await skillsOf(root, '.agents')).toHaveLength(9);
    expect(await exists(path.join(root, '.claude'))).toBe(false);
  }, TIMEOUT);

  it('swaps only the runtime when the format does not change', async () => {
    const p = await v2Project(root);
    const src = await bundle('1.0.4');
    await copyTree(path.join(src, '.grovespec'), path.join(root, '.grovespec'));
    await copyTree(path.join(src, '.claude'), path.join(root, '.claude'));
    await fs.writeFile(path.join(root, '.grovespec', 'VERSION'), '0.99.0\n');
    await p.git('config', 'user.name', 't');
    await p.git('config', 'user.email', 't@t');
    await p.commitAll('runtime 0.99.0');

    expect(await grovespecUpgradeOffer(root)).toEqual({ from: '0.99.0', to: '1.0.4', migrates: false });
    const result = await runGrovespecUpgrade(root, undefined, IDLE);
    expect(result.upgraded).toBe(true);
    if (!result.upgraded) return;
    expect(result.commits.map((c) => c.subject)).toEqual(['chore(grovespec): upgrade GroveSpec 0.99.0 -> 1.0.4 (runtime and skills)']);
    expect(await installedGrovespecRuntime(root)).toBe('1.0.4');
  }, TIMEOUT);

  it('moves an install whose setup never ran (no config) by the runtime swap alone — it has no records to migrate (BS-59)', async () => {
    // A copied runtime and skills, nothing else of GroveSpec: 1.0's `migrate specs` refuses such a project.
    const src = await bundle('0.30.1');
    await copyTree(path.join(src, '.grovespec'), path.join(root, '.grovespec'));
    for (const host of ['.claude', '.agents']) await copyTree(path.join(src, host), path.join(root, host));
    await fs.writeFile(path.join(root, 'README.md'), '# app\n');
    const git = async (...args: string[]) => (await run('git', ['-C', root, ...args])).stdout.trim();
    await git('init', '-q', '-b', 'main');
    await git('config', 'user.name', 't');
    await git('config', 'user.email', 't@t');
    await git('config', 'commit.gpgsign', 'false');
    await git('config', 'core.autocrlf', 'false');
    await git('add', '-A');
    await git('commit', '-q', '-m', 'chore: initialize repository with GroveSpec runtime');

    expect(await grovespecUpgradeOffer(root)).toEqual({ from: '0.30.1', to: '1.0.4', migrates: false });
    const result = await runGrovespecUpgrade(root, undefined, IDLE);
    expect(result).toMatchObject({ upgraded: true, from: '0.30.1', to: '1.0.4' });
    if (!result.upgraded) return;
    expect(result.commits.map((c) => c.subject)).toEqual(['chore(grovespec): upgrade GroveSpec 0.30.1 -> 1.0.4 (runtime and skills)']);
    expect(await installedGrovespecRuntime(root)).toBe('1.0.4');
    expect(await exists(path.join(root, '.grovespec', 'config.yaml'))).toBe(false);
    expect(await git('status', '--porcelain')).toBe('');
  }, TIMEOUT);
});

describe('GrovespecUpgradeService (BS-52)', () => {
  it('holds the methodology lock for the whole move and releases it on a refusal', async () => {
    const events: string[] = [];
    const service = new GrovespecUpgradeService({
      hold: async () => {
        events.push('hold');
        return () => events.push('release');
      },
      resolvePath: async () => {
        events.push('resolve');
        return path.join(os.tmpdir(), 'gs-upgrade-none-such');
      },
      methodologyOf: async () => 'bmad',
      activity: () => IDLE,
    });
    await expect(service.upgrade('p')).rejects.toMatchObject({ code: 'NOT_GROVESPEC' });
    expect(events).toEqual(['hold', 'resolve', 'release']);
  });
});
