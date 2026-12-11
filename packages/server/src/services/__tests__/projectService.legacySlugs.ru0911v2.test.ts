/**
 * RU-09.1.1 v2 #90 (verify104 new-A, owner answer Q78 ⓐ): after a 1.9.0 → 2.0 upgrade a POSIX
 * project goes by the engine's name (`-root-…`), and the name its records had under 1.9.0
 * (`root-…`) is gone from the list — a 1.9.0 tab or a bookmark under it found no project. The
 * list now carries each project's old names (`legacySlugs`), lists a hidden copy under each old
 * name a 1.9.0 screen may still hold (a hidden twin's, a finished engine-name rename's), and the
 * REST routes and socket joins read the current name for an old one.
 *
 * Real folders under a temporary projects folder; the paths the records name are POSIX paths
 * that do not exist here, so their existence is stubbed — and the 1.9.0 name is worked out as on
 * POSIX (`legacyClaudeProjectSlugs` reads nothing on Windows for a POSIX path).
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('../../utils/claudeProjectSlug.js', async () => {
  const actual = await vi.importActual<typeof import('../../utils/claudeProjectSlug.js')>('../../utils/claudeProjectSlug.js');
  return {
    ...actual,
    // POSIX 1.9.0 naming: the engine's name of the path as given, one leading `-` dropped.
    legacyClaudeProjectSlugs: (p: string) => (p.startsWith('/') ? [p.replace(/[^a-zA-Z0-9-]/g, '-').replace(/^-/, '')] : []),
  };
});

import { projectService } from '../projectService.js';
import { relocationGate } from '../projectRelocationGate.js';
import { knownCurrentSlug, resetLegacySlugAliasesForTests } from '../../utils/legacySlugAliases.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hammoc-ru0911-90-'));
let projectsDir = '';
let existing = new Set<string>();

function folder(slug: string, originalPath: string): void {
  fs.mkdirSync(path.join(projectsDir, slug), { recursive: true });
  fs.writeFileSync(path.join(projectsDir, slug, 'sessions-index.json'), JSON.stringify({ originalPath, entries: [] }));
}

const UPG = '/root/projects/upg-main';
const NOW = '-root-projects-upg-main';
const OLD = 'root-projects-upg-main';

beforeEach(() => {
  projectsDir = fs.mkdtempSync(path.join(root, 'projects-'));
  existing = new Set([UPG]);
  vi.spyOn(projectService, 'getClaudeProjectsDir').mockReturnValue(projectsDir);
  vi.spyOn(projectService, 'checkPathExists').mockImplementation(async (p: string) => existing.has(p));
  relocationGate.resetForTests();
  resetLegacySlugAliasesForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  relocationGate.resetForTests();
  resetLegacySlugAliasesForTests();
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

async function screenList() {
  return projectService.withLegacyNames(await projectService.scanProjects());
}

describe('RU-09.1.1 v2 #90 — a project\'s old names in the list', () => {
  it('while the 1.9.0 twin is still there: the old name rides the project, a hidden copy answers a 1.9.0 screen', async () => {
    folder(NOW, UPG);
    folder(OLD, UPG);

    const list = await screenList();

    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ projectSlug: NOW, legacySlugs: [OLD] });
    expect(list[0].hidden).toBeFalsy();
    expect(list[1]).toMatchObject({ projectSlug: OLD, originalPath: UPG, hidden: true });
    expect(list[1].legacySlugs).toBeUndefined();
    expect(knownCurrentSlug(OLD)).toBe(NOW);
    expect(knownCurrentSlug(NOW)).toBe(NOW);
    // Every other reader of the scan sees the project once, by its current name.
    expect((await projectService.scanProjects()).map((p) => p.projectSlug)).toEqual([NOW]);
  });

  it('after the rename: the old name computed from the path still rides the project; no copy without evidence', async () => {
    folder(NOW, UPG);

    const list = await screenList();

    expect(list.map((p) => [p.projectSlug, p.legacySlugs])).toEqual([[NOW, [OLD]]]);
    expect(knownCurrentSlug(OLD)).toBe(NOW);
  });

  it('after the rename: a finished engine-name rename is evidence — a hidden copy, and a link spelling\'s name the path no longer gives', async () => {
    folder(NOW, UPG);
    relocationGate.setEngineRenameReader(async () => [
      { from: OLD, to: NOW },
      { from: 'srv-upg-main', to: NOW },
    ]);

    const list = await screenList();

    expect(list[0]).toMatchObject({ projectSlug: NOW });
    expect([...(list[0].legacySlugs ?? [])].sort()).toEqual([OLD, 'srv-upg-main']);
    expect(list.slice(1).map((p) => [p.projectSlug, p.hidden, p.originalPath]).sort()).toEqual([
      [OLD, true, UPG],
      ['srv-upg-main', true, UPG],
    ]);
    expect(knownCurrentSlug('srv-upg-main')).toBe(NOW);
  });

  it('a current name always wins: the 1.9.0 name of /-x/y is the current name of /x/y', async () => {
    existing = new Set(['/-x/y', '/x/y']);
    folder('--x-y', '/-x/y');
    folder('-x-y', '/x/y');

    const list = await screenList();

    expect(list.map((p) => p.projectSlug).sort()).toEqual(['--x-y', '-x-y']);
    expect(list.every((p) => !p.legacySlugs?.includes('-x-y'))).toBe(true);
    expect(knownCurrentSlug('-x-y')).toBe('-x-y');
  });

  it('a folder under the old name that names another path keeps the name from the project (a gone /x/y)', async () => {
    existing = new Set(['/-x/y']);
    folder('--x-y', '/-x/y');
    folder('-x-y', '/x/y');

    const list = await screenList();

    expect(list.map((p) => [p.projectSlug, p.legacySlugs])).toEqual([['--x-y', undefined]]);
    expect(knownCurrentSlug('-x-y')).toBe('-x-y');
  });

  it('an old name two projects claim stands for neither', async () => {
    existing = new Set([UPG, '/srv/other']);
    folder(NOW, UPG);
    folder('-srv-other', '/srv/other');
    relocationGate.setEngineRenameReader(async () => [{ from: OLD, to: '-srv-other' }]);

    const list = await screenList();

    expect(list.some((p) => p.legacySlugs?.includes(OLD))).toBe(false);
    expect(list.some((p) => p.projectSlug === OLD)).toBe(false);
    expect(knownCurrentSlug(OLD)).toBe(OLD);
  });
});
