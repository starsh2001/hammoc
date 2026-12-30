/**
 * Story BS-54 — the WeaveDoc upgrade against real repositories and the real
 * bundled runtime: a schema-4 project on an older runtime gets the new runtime
 * and skills in one commit; a schema-3 mine is moved to schema 4 by the bundled
 * runtime's own `migrate v4` in a second; and every refusal leaves the project
 * exactly as it was.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { bundledVersionDirs } from '../../utils/bundledMethodology.js';
import { weavedocUpgradeOffer, runWeavedocUpgrade, installedWeavedocRuntime } from '../weavedocUpgrade.js';
import { WeavedocUpgradeService } from '../weavedocUpgradeService.js';

const run = promisify(execFile);
const IDLE = { turns: 0, chainItems: 0, runners: 0 };
const TIMEOUT = 180_000;

async function newestBundle(): Promise<{ dir: string; version: string }> {
  const dir = (await bundledVersionDirs('weavedoc'))[0];
  if (!dir) throw new Error('no WeaveDoc bundle');
  return { dir, version: path.basename(dir) };
}

async function copyTree(src: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true });
  for (const e of await fs.readdir(src, { withFileTypes: true })) {
    if (e.isDirectory()) await copyTree(path.join(src, e.name), path.join(dest, e.name));
    else await fs.copyFile(path.join(src, e.name), path.join(dest, e.name));
  }
}

const L7 = '배송은 영업일 기준 7일 이내다.';
const LPAY = '대금은 계약 후 30일 안에 지급한다.';
const material = (id: string, body: string) =>
  `---\nid: ${id}\ntitle: 자료 ${id}\norigin: file\nrole: 회의록\ntopics: [시험]\nformat: md\nsource_path: inbox/${id}.md\nadded: 2026-11-16\nstatus: converted\nsummary: 시험 자료\n---\n${body}`;
const card3 = (id: string, claim: string, body: string) =>
  `---\nid: ${id}\nclaim: "${claim}"\nsource: m001\nlocation: "§납기"\ntags: [일정]\n---\n\n${body}\n`;

interface Project {
  root: string;
  git: (...args: string[]) => Promise<string>;
  head: () => Promise<string>;
}

/**
 * A WeaveDoc project as an older runtime left it: the bundled runtime and skills with
 * VERSION set to `runtime` (an old skill folder beside them), a mine of `schema` with
 * one material and two cards, an unrelated file, and one commit.
 */
async function wdProject(root: string, opts: { runtime: string; schema: number; hosts?: string[] }): Promise<Project> {
  const { dir } = await newestBundle();
  await copyTree(path.join(dir, '.weavedoc'), path.join(root, '.weavedoc'));
  for (const host of opts.hosts ?? ['.claude', '.agents']) {
    await copyTree(path.join(dir, host), path.join(root, host));
    await fs.mkdir(path.join(root, host, 'skills', 'weavedoc-retired'), { recursive: true });
    await fs.writeFile(path.join(root, host, 'skills', 'weavedoc-retired', 'SKILL.md'), 'an old skill\n');
  }
  await fs.writeFile(path.join(root, '.weavedoc', 'VERSION'), `${opts.runtime}\n`);
  const template = await fs.readFile(path.join(dir, '.weavedoc', 'templates', 'config.yaml'), 'utf-8');
  const files: Record<string, string> = {
    '.weavedoc/config.yaml': template.replace(/^version: 4$/m, `version: ${opts.schema}`),
    'project.md': `---\nversion: ${opts.schema}\nlanguage: ko\nroles: [회의록]\n---\n시험 원천.\n`,
    'materials/m001/converted.md': material('m001', `# 계약\n\n## 납기\n\n${L7}\n\n## 대금\n\n${LPAY}\n`),
    'catalog.md': '| id | title | role | origin | status |\n|---|---|---|---|---|\n| m001 | 자료 m001 | 회의록 | file | converted |\n',
    'truths/t001.md': card3('t001', '배송은 영업일 기준 7일 이내다', L7),
    'truths/t002.md': card3('t002', '대금은 계약 후 30일 안에 지급한다', LPAY),
    '.weavedoc-state/id-sequences.json': `${JSON.stringify({ version: 1, next: { conflict: 1, material: 2, truth: 3 } }, null, 2)}\n`,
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
  await git('commit', '-q', '-m', 'the mine');
  return { root, git, head: () => git('rev-parse', 'HEAD') };
}

const exists = async (p: string) => fs.access(p).then(() => true, () => false);
const read = (root: string, rel: string) => fs.readFile(path.join(root, rel), 'utf-8');

describe('WeaveDoc upgrade (BS-54)', () => {
  let root: string;
  let to: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'wd-upgrade-'));
    to = (await newestBundle()).version;
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('offers the newest bundle to an older runtime, the move to a schema-3 mine, and nothing otherwise', async () => {
    await wdProject(root, { runtime: '0.12.7', schema: 4 });
    expect(await weavedocUpgradeOffer(root)).toEqual({ from: '0.12.7', to, migrates: false });
    await fs.writeFile(path.join(root, '.weavedoc', 'VERSION'), `${to}\n`);
    expect(await weavedocUpgradeOffer(root)).toBeUndefined();
    // the same runtime over a schema-3 mine: the move is still owed
    const cfg = path.join(root, '.weavedoc', 'config.yaml');
    await fs.writeFile(cfg, (await fs.readFile(cfg, 'utf-8')).replace(/^version: 4$/m, 'version: 3'));
    await fs.writeFile(path.join(root, 'project.md'), (await read(root, 'project.md')).replace('version: 4', 'version: 3'));
    expect(await weavedocUpgradeOffer(root)).toEqual({ from: to, to, migrates: true });
    // a schema-2 mine needs the bridges Hammoc does not carry
    await fs.writeFile(cfg, (await fs.readFile(cfg, 'utf-8')).replace(/^version: 3$/m, 'version: 2'));
    await fs.writeFile(path.join(root, 'project.md'), (await read(root, 'project.md')).replace('version: 3', 'version: 2'));
    await fs.writeFile(path.join(root, '.weavedoc', 'VERSION'), '0.6.0\n');
    expect(await weavedocUpgradeOffer(root)).toBeUndefined();
    // a runtime newer than any bundle is left alone
    await fs.writeFile(path.join(root, '.weavedoc', 'VERSION'), '99.0.0\n');
    expect(await weavedocUpgradeOffer(root)).toBeUndefined();
    await fs.rm(path.join(root, '.weavedoc', 'VERSION'));
    expect(await weavedocUpgradeOffer(root)).toBeUndefined();
  });

  it('swaps the runtime and skills of a schema-4 project in one commit, keeping the mine and other work', async () => {
    const p = await wdProject(root, { runtime: '0.12.7', schema: 4 });
    const start = await p.head();
    const config = await read(root, '.weavedoc/config.yaml');
    await fs.writeFile(path.join(root, '.weavedoc', 'bin', 'weavedoc.mjs'), '// an old runtime\n');
    await p.git('commit', '-qam', 'old runtime bytes');
    await fs.writeFile(path.join(root, 'notes.txt'), 'edited, not committed\n');

    const result = await runWeavedocUpgrade(root, undefined, IDLE);
    expect(result).toMatchObject({ upgraded: true, from: '0.12.7', to, migrated: false });
    if (!result.upgraded) return;
    expect(result.commits).toHaveLength(1);
    expect(result.commits[0].subject).toBe(`chore(weavedoc): upgrade WeaveDoc 0.12.7 -> ${to} (runtime and skills)`);
    expect(await installedWeavedocRuntime(root)).toBe(to);
    expect(await read(root, '.weavedoc/bin/weavedoc.mjs')).not.toBe('// an old runtime\n');
    expect(await read(root, '.weavedoc/config.yaml')).toBe(config);
    for (const host of ['.claude', '.agents']) expect(await exists(path.join(root, host, 'skills', 'weavedoc-retired'))).toBe(false);
    expect(await read(root, 'notes.txt')).toBe('edited, not committed\n');
    expect(await p.git('status', '--porcelain')).toBe('M notes.txt');
    expect(await p.git('rev-list', '--count', `${start}..HEAD`)).toBe('2');
    expect(await weavedocUpgradeOffer(root)).toBeUndefined();
  }, TIMEOUT);

  it('moves a schema-3 mine to schema 4 with the bundled migrate v4, each step its own commit', async () => {
    const p = await wdProject(root, { runtime: '0.11.0', schema: 3 });
    await fs.writeFile(path.join(root, 'notes.txt'), 'edited, not committed\n');

    const result = await runWeavedocUpgrade(root, undefined, IDLE);
    expect(result).toMatchObject({ upgraded: true, from: '0.11.0', to, migrated: true });
    if (!result.upgraded) return;
    expect(result.commits.map((c) => c.subject)).toEqual([
      `chore(weavedoc): upgrade WeaveDoc 0.11.0 -> ${to} (runtime and skills)`,
      `chore(weavedoc): migrate v4 — the mine moves to schema 4, structure only (WeaveDoc ${to})`,
    ]);
    expect(await read(root, 'project.md')).toMatch(/^version: 4$/m);
    expect(await read(root, '.weavedoc/config.yaml')).toMatch(/^version: 4$/m);
    expect(await exists(path.join(root, 'truths', 'evidence'))).toBe(true);
    // the backup stays beside the mine, ignored by its own .gitignore, never committed
    expect(await exists(path.join(root, '.weavedoc-migration-backup'))).toBe(true);
    expect(await p.git('ls-files', '.weavedoc-migration-backup')).toBe('');
    expect(await p.git('status', '--porcelain')).toBe('M notes.txt');
    expect(await weavedocUpgradeOffer(root)).toBeUndefined();
  }, TIMEOUT);

  it('runs only the move when the runtime is already the bundled one', async () => {
    const p = await wdProject(root, { runtime: to, schema: 3 });
    // the runtime and skills are byte for byte the bundle's: nothing for the swap to commit
    for (const host of ['.claude', '.agents']) await fs.rm(path.join(root, host, 'skills', 'weavedoc-retired'), { recursive: true });
    await p.git('commit', '-qam', 'no retired skill');
    const result = await runWeavedocUpgrade(root, undefined, IDLE);
    expect(result).toMatchObject({ upgraded: true, from: to, to, migrated: true });
    if (!result.upgraded) return;
    expect(result.commits.map((c) => c.subject)).toEqual([`chore(weavedoc): migrate v4 — the mine moves to schema 4, structure only (WeaveDoc ${to})`]);
  }, TIMEOUT);

  it('changes nothing when migrate v4 names a blocker (an open verify run), so the old runtime can finish it', async () => {
    const p = await wdProject(root, { runtime: '0.11.0', schema: 3 });
    await fs.writeFile(path.join(root, 'truths', 'verify.md'), '---\nstatus: in-progress\nround: 1\n---\n\n# Verify\n');
    await p.git('add', '-A');
    await p.git('commit', '-qm', 'a verify run left open');
    const start = await p.head();

    const result = await runWeavedocUpgrade(root, undefined, IDLE);
    expect(result).toMatchObject({ upgraded: false, reason: 'migration' });
    if (result.upgraded) return;
    expect(result.rollback).toBeUndefined();
    expect(result.lines.join('\n')).toMatch(/blocker: truths\/verify\.md is in-progress/);
    expect(await p.head()).toBe(start);
    expect(await installedWeavedocRuntime(root)).toBe('0.11.0');
    expect(await p.git('status', '--porcelain')).toBe('');
  }, TIMEOUT);

  it('refuses uncommitted edits to mine files the move rewrites, and to the runtime it replaces', async () => {
    const p = await wdProject(root, { runtime: '0.11.0', schema: 3 });
    const start = await p.head();
    await fs.appendFile(path.join(root, 'truths', 't001.md'), '\nan edit\n');
    expect(await runWeavedocUpgrade(root, undefined, IDLE)).toMatchObject({ upgraded: false, reason: 'dirty-mine', lines: ['truths/t001.md'] });
    await p.git('checkout', '--', 'truths/t001.md');
    await fs.appendFile(path.join(root, '.weavedoc', 'FORMATS.md'), '\nan edit\n');
    expect(await runWeavedocUpgrade(root, undefined, IDLE)).toMatchObject({ upgraded: false, reason: 'dirty-runtime', lines: ['.weavedoc/FORMATS.md'] });
    expect(await p.head()).toBe(start);
  }, TIMEOUT);

  it('refuses a schema-2 mine, a busy project, staged changes and a folder outside git', async () => {
    const p = await wdProject(root, { runtime: '0.12.7', schema: 4 });
    expect(await runWeavedocUpgrade(root, undefined, { turns: 1, chainItems: 0, runners: 0 })).toMatchObject({ upgraded: false, reason: 'busy' });
    await fs.writeFile(path.join(root, 'notes.txt'), 'staged\n');
    await p.git('add', 'notes.txt');
    expect(await runWeavedocUpgrade(root, undefined, IDLE)).toMatchObject({ upgraded: false, reason: 'staged', lines: ['notes.txt'] });
    await p.git('reset', '-q', '--hard');
    const cfg = path.join(root, '.weavedoc', 'config.yaml');
    await fs.writeFile(cfg, (await fs.readFile(cfg, 'utf-8')).replace(/^version: 4$/m, 'version: 2'));
    await fs.writeFile(path.join(root, 'project.md'), (await read(root, 'project.md')).replace('version: 4', 'version: 2'));
    expect(await runWeavedocUpgrade(root, undefined, IDLE)).toMatchObject({ upgraded: false, reason: 'needs-bridge' });
    await fs.rm(path.join(root, '.git'), { recursive: true, force: true });
    await fs.writeFile(cfg, (await fs.readFile(cfg, 'utf-8')).replace(/^version: 2$/m, 'version: 4'));
    await fs.writeFile(path.join(root, 'project.md'), (await read(root, 'project.md')).replace('version: 2', 'version: 4'));
    expect(await runWeavedocUpgrade(root, undefined, IDLE)).toMatchObject({ upgraded: false, reason: 'not-a-repository' });
  }, TIMEOUT);

  it('names a version that is not bundled as an input error, and a project that does not follow WeaveDoc as an error', async () => {
    await wdProject(root, { runtime: '0.12.7', schema: 4 });
    await expect(runWeavedocUpgrade(root, '0.0.1', IDLE)).rejects.toMatchObject({ code: 'NO_METHODOLOGY_VERSION' });
    const service = new WeavedocUpgradeService({
      hold: async () => () => {},
      resolvePath: async () => root,
      methodologyOf: async () => 'grovespec',
      activity: () => IDLE,
    });
    await expect(service.upgrade('p')).rejects.toMatchObject({ code: 'NOT_WEAVEDOC' });
  }, TIMEOUT);
});
