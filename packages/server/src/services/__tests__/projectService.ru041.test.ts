/**
 * projectService methodology file handling — RU-04.1 v2 verdict regressions
 * (Story 65.4). Real-fs fixtures: link resolution and a cross-volume move
 * cannot be shown through an fs mock.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { projectService } from '../projectService.js';

let tmp: string;
let project: string;
let outside: string;

// The two private steps under test, reached directly so each case stays small.
const svc = projectService as unknown as {
  copyDirRecursive(src: string, dest: string, root?: string): Promise<void>;
  moveEntry(src: string, dest: string): Promise<void>;
  restoreArchiveSubtree(archiveDir: string, projectDir: string, methodology: string): Promise<boolean>;
};

async function write(abs: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf-8');
}

const listing = async (dir: string) => (await fs.readdir(dir)).sort();

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'project-ru041-'));
  project = path.join(tmp, 'project');
  outside = path.join(tmp, 'outside');
  await fs.mkdir(project);
  await fs.mkdir(outside);
});

afterEach(async () => {
  vi.restoreAllMocks();
  // Links first, so the recursive removal below never walks through one.
  for (const link of [path.join(project, '.claude'), path.join(project, '.bmad-core'), path.join(tmp, 'archive', '.bmad-core')]) {
    const st = await fs.lstat(link).catch(() => null);
    if (st?.isSymbolicLink()) await fs.rm(link);
  }
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('projectService — RU-04.1 v2 verdict regressions', () => {
  it('#31 an unclosed code fence inside the managed section does not delete the sections after it', async () => {
    const claudeMd = path.join(project, 'CLAUDE.md');
    await write(
      claudeMd,
      ['# Title', '', '## Methodology', 'managed paragraph', '', '```', 'user code never closed', '', '## My Notes', 'keep me', ''].join('\n'),
    );

    await projectService.updateMethodologyClaudeMdSection(project, 'none');

    const after = await fs.readFile(claudeMd, 'utf-8');
    expect(after).toContain('user code never closed');
    expect(after).toContain('## My Notes');
    expect(after).toContain('keep me');
    expect(after).not.toContain('managed paragraph');
  });

  // RU-04.1.verify.v2 신규-1: an unclosed fence left in the document (restored
  // by #31, or the user's own above the managed section) must not swallow the
  // appended managed section — otherwise every switch adds one more.
  it.each([
    ['inside the managed section', ['# Title', '', '## Methodology', 'managed paragraph', '', '```', 'user code never closed', '', '## My Notes', 'keep me', '']],
    ['above the managed section', ['# Title', '', '````', 'user code never closed', '', '## My Notes', 'keep me', '']],
  ])('신규-1 an unclosed fence %s does not make managed sections pile up across switches', async (_where, lines) => {
    const claudeMd = path.join(project, 'CLAUDE.md');
    await write(claudeMd, lines.join('\n'));

    await projectService.updateMethodologyClaudeMdSection(project, 'grovespec');
    await projectService.updateMethodologyClaudeMdSection(project, 'weavedoc');
    await projectService.updateMethodologyClaudeMdSection(project, 'weavedoc');

    const after = await fs.readFile(claudeMd, 'utf-8');
    expect(after.match(/^## Methodology$/gm)).toHaveLength(1);
    expect(after).toContain('follows the `weavedoc`');
    expect(after).not.toContain('follows the `grovespec`');
    expect(after).toContain('user code never closed');
    expect(after).toContain('keep me');

    await projectService.updateMethodologyClaudeMdSection(project, 'none');
    expect(await fs.readFile(claudeMd, 'utf-8')).not.toContain('## Methodology');
  });

  it('#32 a copy refuses to write through a link that leaves the project', async () => {
    const bundle = path.join(tmp, 'bundle');
    await write(path.join(bundle, '.claude', 'commands', 'BMad', 'dev.md'), 'x');
    await fs.symlink(outside, path.join(project, '.claude'), 'junction');

    await expect(svc.copyDirRecursive(bundle, project)).rejects.toMatchObject({ code: 'METHODOLOGY_SETUP_FAILED' });
    expect(await listing(outside)).toEqual([]);
  });

  it('#32 a restore does not descend into a project link — the archived files stay archived', async () => {
    const archive = path.join(tmp, 'archive');
    await write(path.join(archive, '.claude', 'commands', 'BMad', 'dev.md'), 'archived');
    await fs.symlink(outside, path.join(project, '.claude'), 'junction');

    const emptied = await svc.restoreArchiveSubtree(archive, project, 'bmad');

    expect(emptied).toBe(false);
    expect(await listing(outside)).toEqual([]);
    expect(await fs.readFile(path.join(archive, '.claude', 'commands', 'BMad', 'dev.md'), 'utf-8')).toBe('archived');
  });

  it('#33 a cross-volume move of a linked marker moves the link, not the tree it points at', async () => {
    await write(path.join(outside, 'foreign.txt'), 'foreign');
    const src = path.join(project, '.bmad-core');
    const dest = path.join(tmp, 'archive', '.bmad-core');
    await fs.symlink(outside, src, 'junction');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('EXDEV'), { code: 'EXDEV' }));

    await svc.moveEntry(src, dest);

    expect((await fs.lstat(dest)).isSymbolicLink()).toBe(true);
    expect(await fs.lstat(src).catch(() => null)).toBeNull();
    expect(await fs.readFile(path.join(outside, 'foreign.txt'), 'utf-8')).toBe('foreign');
  });

  it('#34 an archive rotation keeps only the newest three rotated snapshots', async () => {
    vi.stubEnv('HAMMOC_HOME_OVERRIDE', path.join(tmp, 'home'));
    try {
      const archiveRoot = path.join(tmp, 'home', '.hammoc', 'methodology-archive', 'ru041-slug');
      const bak = (stamp: string) => path.join(archiveRoot, `bmad.bak-${stamp}`);
      // The canonical archive already holds `.bmad-core`, so archiving again rotates it.
      await write(path.join(archiveRoot, 'bmad', '.bmad-core', 'old.md'), 'previous');
      const older = ['2026-01-01T00-00-00-000Z', '2026-02-01T00-00-00-000Z', '2026-03-01T00-00-00-000Z', '2026-04-01T00-00-00-000Z'];
      for (const stamp of older) await write(path.join(bak(stamp), '.bmad-core', 'x.md'), stamp);
      // Not candidates: a hand-named sibling, another methodology's snapshot, and
      // a LINK carrying the oldest matching name (neither followed nor removed).
      await write(path.join(archiveRoot, 'bmad.bak-keepme', 'x.md'), 'mine');
      await write(path.join(archiveRoot, 'grovespec.bak-2025-01-01T00-00-00-000Z', 'x.md'), 'other');
      await write(path.join(outside, 'foreign.txt'), 'foreign');
      const linkName = bak('2025-01-01T00-00-00-000Z');
      await fs.symlink(outside, linkName, 'junction');
      await write(path.join(project, '.bmad-core', 'new.md'), 'current');

      await projectService.archivePathsForMethodology(project, 'ru041-slug', 'bmad', ['.bmad-core']);

      const entries = await listing(archiveRoot);
      const rotated = entries.filter((e) => /^bmad\.bak-\d{4}-/.test(e) && e !== path.basename(linkName));
      // The snapshot just rotated aside + the two newest older ones.
      expect(rotated).toHaveLength(3);
      expect(rotated).toContain('bmad.bak-2026-04-01T00-00-00-000Z');
      expect(rotated).toContain('bmad.bak-2026-03-01T00-00-00-000Z');
      expect(entries).not.toContain('bmad.bak-2026-02-01T00-00-00-000Z');
      expect(entries).not.toContain('bmad.bak-2026-01-01T00-00-00-000Z');
      expect(entries).toEqual(
        expect.arrayContaining(['bmad', 'bmad.bak-keepme', 'grovespec.bak-2025-01-01T00-00-00-000Z', path.basename(linkName)]),
      );
      expect(await fs.readFile(path.join(outside, 'foreign.txt'), 'utf-8')).toBe('foreign');
      expect(await fs.readFile(path.join(archiveRoot, 'bmad', '.bmad-core', 'new.md'), 'utf-8')).toBe('current');
      await fs.rm(linkName);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
