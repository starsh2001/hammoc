/**
 * RU-10.2.2 v2 verdict regressions — snippet store (#1–#7) and the bundled snippet prompts
 * whose contract with their callers drifted (#24, #25).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { snippetService } from '../snippetService.js';
import { projectService } from '../projectService.js';
import { resolveSnippet } from '../../utils/snippetResolver.js';

const BUNDLED_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'snippets');

describe('RU-10.2.2 v2 — snippet store', () => {
  let tmpHome: string;
  let tmpProject: string;
  let tmpBundled: string;

  const userDir = () => path.join(tmpHome, '.hammoc', 'snippets');
  const projectDir = () => path.join(tmpProject, '.hammoc', 'snippets');

  /** Put a file in place with an old mtime, so any later write visibly changes it. */
  async function seed(file: string, content: string): Promise<string> {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content, 'utf-8');
    const old = new Date('2020-01-01T00:00:00.000Z');
    await fs.utimes(file, old, old);
    return (await fs.stat(file)).mtime.toISOString();
  }

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'snip-ru1022-home-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'snip-ru1022-proj-'));
    tmpBundled = await fs.mkdtemp(path.join(os.tmpdir(), 'snip-ru1022-bundle-'));
    process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
    process.env.HAMMOC_BUNDLED_SNIPPETS_DIR = tmpBundled;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HOME_OVERRIDE;
    delete process.env.HAMMOC_BUNDLED_SNIPPETS_DIR;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
    await fs.rm(tmpBundled, { recursive: true, force: true });
  });

  it('#1 copy "rename" to a name that is also taken is a 409 and leaves that snippet alone', async () => {
    await seed(path.join(userDir(), 'foo.md'), 'user foo\n');
    await seed(path.join(userDir(), 'bar.md'), 'user bar\n');
    await seed(path.join(projectDir(), 'foo.md'), 'project foo\n');

    await expect(snippetService.copy({
      sourceScope: 'project', sourceProjectSlug: 'p', sourceName: 'foo',
      targetScope: 'user', targetName: 'bar', onConflict: 'rename',
    })).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_FILE_EXISTS.code });
    expect(await fs.readFile(path.join(userDir(), 'bar.md'), 'utf-8')).toBe('user bar\n');
  });

  it('#1 copy "rename" to a free name still copies', async () => {
    await seed(path.join(userDir(), 'foo.md'), 'user foo\n');
    await seed(path.join(projectDir(), 'foo.md'), 'project foo\n');
    const res = await snippetService.copy({
      sourceScope: 'project', sourceProjectSlug: 'p', sourceName: 'foo',
      targetScope: 'user', targetName: 'foo2', onConflict: 'rename',
    });
    expect(res.target.name).toBe('foo2');
    expect(await fs.readFile(path.join(userDir(), 'foo2.md'), 'utf-8')).toBe('project foo\n');
  });

  it('#2 overwrite-copy onto a legacy extension-less snippet rewrites it in place — one file, one card, %name sees the new body', async () => {
    await seed(path.join(userDir(), 'foo'), 'OLD\n');
    await seed(path.join(projectDir(), 'foo.md'), 'NEW\n');

    await snippetService.copy({
      sourceScope: 'project', sourceProjectSlug: 'p', sourceName: 'foo',
      targetScope: 'user', onConflict: 'overwrite',
    });

    expect(await fs.readFile(path.join(userDir(), 'foo'), 'utf-8')).toBe('NEW\n');
    await expect(fs.stat(path.join(userDir(), 'foo.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    const cards = (await snippetService.list({})).snippets.filter((s) => s.scope === 'user' && s.name === 'foo');
    expect(cards).toHaveLength(1);
    expect((await snippetService.read({ scope: 'user', name: 'foo' })).content).toBe('NEW\n');
    // The runtime resolver (user scope = os.homedir(), sandboxed per worker) agrees with the editor.
    const realUserDir = path.join(os.homedir(), '.hammoc', 'snippets');
    const legacy = path.join(realUserDir, 'ru1022-legacy');
    await seed(legacy, 'OLD\n');
    await seed(path.join(projectDir(), 'ru1022-legacy.md'), 'NEW\n');
    process.env.HAMMOC_HOME_OVERRIDE = os.homedir();
    try {
      await snippetService.copy({
        sourceScope: 'project', sourceProjectSlug: 'p', sourceName: 'ru1022-legacy',
        targetScope: 'user', onConflict: 'overwrite',
      });
      await fs.rm(path.join(projectDir(), 'ru1022-legacy.md'));
      expect(await resolveSnippet('%ru1022-legacy', tmpProject, tmpBundled)).toEqual(['NEW']);
    } finally {
      await fs.rm(legacy, { force: true });
      await fs.rm(`${legacy}.md`, { force: true });
    }
  });

  it('#3 two saves holding the same mtime: the second is STALE_WRITE, not a silent overwrite', async () => {
    const mtime = await seed(path.join(userDir(), 'race.md'), 'base\n');
    const results = await Promise.allSettled([
      snippetService.update({ scope: 'user', name: 'race' }, { content: 'A\n', expectedMtime: mtime }),
      snippetService.update({ scope: 'user', name: 'race' }, { content: 'B\n', expectedMtime: mtime }),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const stale = results.filter(
      (r) => r.status === 'rejected' && (r.reason as { code?: string }).code === HARNESS_ERRORS.HARNESS_STALE_WRITE.code,
    );
    expect(ok).toHaveLength(1);
    expect(stale).toHaveLength(1);
  });

  it('#4 two creates of the same new name: exactly one succeeds, the other is HARNESS_FILE_EXISTS', async () => {
    const results = await Promise.allSettled([
      snippetService.create({ scope: 'user', name: 'twin' }, { content: 'first\n' }),
      snippetService.create({ scope: 'user', name: 'twin' }, { content: 'second\n' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ code: HARNESS_ERRORS.HARNESS_FILE_EXISTS.code });
  });

  it('#4 a create that finds a file appeared meanwhile is HARNESS_FILE_EXISTS (exclusive write)', async () => {
    await seed(path.join(userDir(), 'late.md'), 'other writer\n');
    await expect(
      snippetService.create({ scope: 'user', name: 'late' }, { content: 'mine\n' }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_FILE_EXISTS.code });
    expect(await fs.readFile(path.join(userDir(), 'late.md'), 'utf-8')).toBe('other writer\n');
  });

  it('#5 a save carrying an mtime for a snippet deleted meanwhile is STALE_WRITE and does not revive it', async () => {
    const file = path.join(userDir(), 'gone.md');
    const mtime = await seed(file, 'body\n');
    await snippetService.delete({ scope: 'user', name: 'gone' }, {});
    await expect(
      snippetService.update({ scope: 'user', name: 'gone' }, { content: 'stale edit\n', expectedMtime: mtime }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('#5 an update without an mtime still creates (the forgiving path stays)', async () => {
    await snippetService.update({ scope: 'user', name: 'fresh' }, { content: 'x\n' });
    expect(await fs.readFile(path.join(userDir(), 'fresh.md'), 'utf-8')).toBe('x\n');
  });

  it('#6 writes over the 100KB read limit are refused (create, update, copy) — nothing is written', async () => {
    const big = 'a'.repeat(102_401);
    await expect(snippetService.create({ scope: 'user', name: 'big' }, { content: big }))
      .rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_FILE_TOO_LARGE.code, limitBytes: 102_400 });
    await expect(snippetService.update({ scope: 'user', name: 'big' }, { content: big }))
      .rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_FILE_TOO_LARGE.code, limitBytes: 102_400 });
    await expect(fs.stat(path.join(userDir(), 'big.md'))).rejects.toMatchObject({ code: 'ENOENT' });

    await fs.mkdir(projectDir(), { recursive: true });
    await fs.writeFile(path.join(projectDir(), 'huge.md'), big, 'utf-8');
    await expect(snippetService.copy({
      sourceScope: 'project', sourceProjectSlug: 'p', sourceName: 'huge', targetScope: 'user',
    })).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_FILE_TOO_LARGE.code, limitBytes: 102_400 });
    await expect(fs.stat(path.join(userDir(), 'huge.md'))).rejects.toMatchObject({ code: 'ENOENT' });

    // Multi-byte text is measured in bytes, the unit the read side checks.
    const wide = '가'.repeat(34_200); // 102,600 bytes in UTF-8
    await expect(snippetService.create({ scope: 'user', name: 'wide' }, { content: wide }))
      .rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_FILE_TOO_LARGE.code, limitBytes: 102_400 });
  });

  it('#7 a name the snippet screen accepts with ".." inside it also runs as %name', async () => {
    await snippetService.create({ scope: 'project', projectSlug: 'p', name: 'release..notes' }, { content: 'notes body' });
    expect(await resolveSnippet('%release..notes', tmpProject, tmpBundled)).toEqual(['notes body']);
    // Whole-name traversal stays refused.
    await expect(resolveSnippet('%..', tmpProject, tmpBundled)).rejects.toMatchObject({ code: 'PARSE_ERROR' });
  });
});

describe('RU-10.2.2 v2 — bundled snippet prompts match their callers', () => {
  async function bundled(name: string): Promise<string> {
    return fs.readFile(path.join(BUNDLED_SRC, name), 'utf-8');
  }

  it('#24 the lint Fix snippets only use the two arguments the harness panels pass ({arg1} file, {arg2} problem)', async () => {
    const names = (await fs.readdir(BUNDLED_SRC)).filter((n) => n.startsWith('fix-lint-'));
    expect(names).toContain('fix-lint-regex-invalid');
    for (const name of names) {
      const placeholders = (await bundled(name)).match(/\{arg\d+\}/g) ?? [];
      for (const p of placeholders) expect([name, p]).toEqual([name, expect.stringMatching(/^\{arg[12]\}$/)]);
    }
  });

  it('#25 story promotion saves where the board reads stories (devStoryLocation) and links the issue', async () => {
    const promote = await bundled('promote-to-story');
    expect(promote).toContain('devStoryLocation');
    expect(promote).toContain('## Linked Story');
    expect(promote).not.toMatch(/Save the story document to `docs\/stories\/`/);

    const brownfield = await bundled('brownfield-create-story');
    expect(brownfield).toContain('devStoryLocation');
    expect(brownfield).not.toMatch(/Save the story file as docs\/stories\//);
  });
});

describe('RU-10.2.2 v2 #8 — links in the snippet folders (owner decision ③)', () => {
  // Folder links as junctions on Windows — no privilege needed, unlike file symlinks.
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  let tmpHome: string;
  let tmpProject: string;
  let outside: string;

  const projectDir = () => path.join(tmpProject, '.hammoc', 'snippets');
  const denied = { code: 'HARNESS_PATH_DENIED' };

  /** Remove a link itself (never what it points at); a non-link is left alone. */
  async function unlinkLink(p: string): Promise<void> {
    const st = await fs.lstat(p).catch(() => null);
    if (!st?.isSymbolicLink()) return;
    await fs.unlink(p).catch(() => fs.rmdir(p));
  }

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'snip-ru1022-8-home-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'snip-ru1022-8-proj-'));
    outside = await fs.mkdtemp(path.join(os.tmpdir(), 'snip-ru1022-8-out-'));
    process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HOME_OVERRIDE;
    vi.restoreAllMocks();
    // Links first, so removing a folder never walks into what a link points at.
    await unlinkLink(projectDir());
    await unlinkLink(path.join(tmpProject, '.hammoc', 'snippets', 'x.md'));
    await unlinkLink(path.join(tmpHome, '.hammoc', 'snippets'));
    await fs.rm(tmpProject, { recursive: true, force: true });
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('a project snippets folder linked outside the project: read, list, update, create, delete and copy are refused, the outside file untouched', async () => {
    await fs.writeFile(path.join(outside, 'x.md'), 'OUTSIDE\n', 'utf-8');
    await fs.mkdir(path.dirname(projectDir()), { recursive: true });
    await fs.symlink(outside, projectDir(), linkType);
    const ref = { scope: 'project' as const, projectSlug: 'p', name: 'x' };

    await expect(snippetService.read(ref)).rejects.toMatchObject(denied);
    expect((await snippetService.list({ projectSlug: 'p' })).snippets.filter((c) => c.scope === 'project')).toEqual([]);
    await expect(snippetService.update(ref, { content: 'PWNED\n' })).rejects.toMatchObject(denied);
    await expect(snippetService.create({ ...ref, name: 'fresh' }, { content: 'PWNED\n' })).rejects.toMatchObject(denied);
    await expect(snippetService.delete(ref, {})).rejects.toMatchObject(denied);
    await fs.mkdir(path.join(tmpHome, '.hammoc', 'snippets'), { recursive: true });
    await fs.writeFile(path.join(tmpHome, '.hammoc', 'snippets', 'x.md'), 'user\n', 'utf-8');
    await expect(snippetService.copy({
      sourceScope: 'user', sourceName: 'x', targetScope: 'project', targetProjectSlug: 'p', onConflict: 'overwrite',
    })).rejects.toMatchObject(denied);

    expect(await fs.readFile(path.join(outside, 'x.md'), 'utf-8')).toBe('OUTSIDE\n');
    expect(await fs.readdir(outside)).toEqual(['x.md']);
  });

  it('a single project snippet linked to an outside file is refused (where the OS lets a test make file links)', async (ctx) => {
    await fs.writeFile(path.join(outside, 'target.txt'), 'OUTSIDE\n', 'utf-8');
    await fs.mkdir(projectDir(), { recursive: true });
    try {
      await fs.symlink(path.join(outside, 'target.txt'), path.join(projectDir(), 'x.md'), 'file');
    } catch {
      ctx.skip(); // Windows without the symlink privilege — the folder case above covers it
      return;
    }
    const ref = { scope: 'project' as const, projectSlug: 'p', name: 'x' };
    await expect(snippetService.read(ref)).rejects.toMatchObject(denied);
    await expect(snippetService.update(ref, { content: 'PWNED\n' })).rejects.toMatchObject(denied);
    expect(await fs.readFile(path.join(outside, 'target.txt'), 'utf-8')).toBe('OUTSIDE\n');
  });

  it('a link that stays inside the project is followed', async () => {
    const inside = path.join(tmpProject, 'shared-snippets');
    await fs.mkdir(inside, { recursive: true });
    await fs.writeFile(path.join(inside, 'x.md'), 'inside\n', 'utf-8');
    await fs.mkdir(path.dirname(projectDir()), { recursive: true });
    await fs.symlink(inside, projectDir(), linkType);
    const ref = { scope: 'project' as const, projectSlug: 'p', name: 'x' };

    expect((await snippetService.read(ref)).content).toBe('inside\n');
    await snippetService.update(ref, { content: 'edited\n' });
    expect(await fs.readFile(path.join(inside, 'x.md'), 'utf-8')).toBe('edited\n');
    expect((await snippetService.list({ projectSlug: 'p' })).snippets.some((c) => c.scope === 'project' && c.name === 'x')).toBe(true);
  });

  it('a user snippets folder linked elsewhere (dotfiles) is followed — read and save land on the link target', async () => {
    const dotfiles = path.join(outside, 'dotfiles-snippets');
    await fs.mkdir(dotfiles, { recursive: true });
    await fs.writeFile(path.join(dotfiles, 'mine.md'), 'mine\n', 'utf-8');
    const userDir = path.join(tmpHome, '.hammoc', 'snippets');
    await fs.mkdir(path.dirname(userDir), { recursive: true });
    await fs.symlink(dotfiles, userDir, linkType);
    const ref = { scope: 'user' as const, name: 'mine' };

    expect((await snippetService.read(ref)).content).toBe('mine\n');
    await snippetService.update(ref, { content: 'edited\n' });
    expect(await fs.readFile(path.join(dotfiles, 'mine.md'), 'utf-8')).toBe('edited\n');  });
});
