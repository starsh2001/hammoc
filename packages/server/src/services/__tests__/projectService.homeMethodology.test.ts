/**
 * RU-04.1 v2 verify13 new-A (verdict #39): a project registered at the user's home took a
 * methodology like any other folder — the bundle copy put `.claude/commands/BMad`,
 * `.claude/skills/<m>-*` and `.agents/skills/*` in the folders both engines read as USER scope,
 * so every project got them. Owner answer Q13 ⓐ: the server refuses a methodology at the home
 * (create registers the project and installs nothing, install and a switch to a methodology are
 * refused before any file moves, a switch to 'none' stays open), and the path check tells the
 * new project dialog. Real services on a real file system; the home is the suite's per-worker
 * sandbox (vitest.setup.ts), which is also what the engines would read here.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

delete process.env.HAMMOC_HOME_OVERRIDE;
const home = os.homedir(); // the per-worker sandbox

const { projectService } = await import('../projectService.js');
const { isUserHomeFolder } = await import('../../utils/hammocSelfRoots.js');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'home-methodology-'));
const links: string[] = [];

/** What a methodology bundle would have planted in the engines' user scope. */
function userScopeBundleFiles(root: string): string[] {
  const found: string[] = [];
  for (const rel of ['.bmad-core', path.join('.claude', 'commands', 'BMad'), '.grovespec', '.weavedoc']) {
    if (fs.existsSync(path.join(root, rel))) found.push(rel);
  }
  for (const rel of [path.join('.agents', 'skills'), path.join('.claude', 'skills')]) {
    const dir = path.join(root, rel);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (/^(bmad|grovespec|weavedoc)/i.test(name)) found.push(path.join(rel, name));
    }
  }
  return found;
}

function seedBmad(root: string): void {
  fs.mkdirSync(path.join(root, '.bmad-core'), { recursive: true });
  fs.writeFileSync(path.join(root, '.bmad-core', 'core-config.yaml'), 'markdownExploder: true\nslashPrefix: BMad\n');
  fs.mkdirSync(path.join(root, '.claude', 'commands', 'BMad'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude', 'commands', 'BMad', 'dev.md'), '# dev\n');
}

function clearBundles(root: string): void {
  for (const rel of ['.bmad-core', path.join('.claude', 'commands'), path.join('.claude', 'skills'), '.agents', '.grovespec', '.weavedoc']) {
    fs.rmSync(path.join(root, rel), { recursive: true, force: true });
  }
}

beforeAll(() => {
  // A junction (Windows) / symbolic link to the home — another spelling of the same folder.
  const via = path.join(base, 'home-link');
  fs.symlinkSync(home, via, process.platform === 'win32' ? 'junction' : 'dir');
  links.push(via);
});

afterAll(() => {
  for (const at of links) fs.rmSync(at, { force: true, recursive: false });
  fs.rmSync(base, { recursive: true, force: true });
  clearBundles(home);
});

describe('the home folder takes no methodology (RU-04.1 v2 verify13 new-A)', { timeout: 120_000 }, () => {
  it('the home judgement sees every spelling of the home, and nothing above, inside or beside it', async () => {
    expect(await isUserHomeFolder(home)).toBe(true);
    expect(await isUserHomeFolder(home + path.sep)).toBe(true);
    expect(await isUserHomeFolder(links[0])).toBe(true);
    expect(await isUserHomeFolder(fs.realpathSync.native(home))).toBe(true);
    if (process.platform === 'win32') expect(await isUserHomeFolder(home.toUpperCase())).toBe(true);
    expect(await isUserHomeFolder(path.dirname(home))).toBe(false);
    expect(await isUserHomeFolder(path.join(home, 'work', 'app'))).toBe(false);
    expect(await isUserHomeFolder(base)).toBe(false);
  });

  it('the path check carries the home mark only for the home', async () => {
    expect((await projectService.validatePath(home)).isHomeDirectory).toBe(true);
    expect((await projectService.validatePath(links[0])).isHomeDirectory).toBe(true);
    const inside = path.join(home, 'inside-check');
    fs.mkdirSync(inside, { recursive: true });
    expect((await projectService.validatePath(inside)).isHomeDirectory).toBeUndefined();
    expect((await projectService.validatePath(path.join(home, 'not-made-yet'))).isHomeDirectory).toBeUndefined();
  });

  it('creating the home project with a named methodology registers it and copies no bundle', async () => {
    // BMad named explicitly. Leaving the methodology out no longer asks for one at all
    // (RU-09.1.1 v2 #83 — Story 65.7 Q50), so the refusal is pinned on a request that asks.
    const first = await projectService.createProject({ path: home, methodology: 'bmad' });
    expect(first.isExisting).toBe(false);
    expect(first.bmadSetupErrorCode).toBe('METHODOLOGY_HOME_REFUSED');
    expect(first.project.methodology).toBe('none');
    expect(userScopeBundleFiles(home)).toEqual([]);

    // The same home through its link, naming GroveSpec: that spelling is the registered home
    // project, and the copy primitive itself refuses it.
    const viaLink = await projectService.createProject({ path: links[0], methodology: 'grovespec' });
    expect(viaLink.isExisting || viaLink.bmadSetupErrorCode === 'METHODOLOGY_HOME_REFUSED').toBe(true);
    const version = (await projectService.getMethodologyVersions('grovespec'))[0];
    await expect(projectService.installMethodology(links[0], 'grovespec', version)).rejects.toMatchObject({
      code: 'METHODOLOGY_HOME_REFUSED',
    });
    expect(userScopeBundleFiles(home)).toEqual([]);
  });

  it('installing into the home project is refused, forced or not, and writes nothing', async () => {
    const { project } = await projectService.createProject({ path: home, methodology: 'none' });
    for (const force of [false, true]) {
      await expect(projectService.installMethodologyForProject(project.projectSlug, 'bmad', undefined, force)).rejects.toMatchObject({
        code: 'METHODOLOGY_HOME_REFUSED',
      });
    }
    await expect(projectService.installMethodologyForProject(project.projectSlug, 'weavedoc')).rejects.toMatchObject({
      code: 'METHODOLOGY_HOME_REFUSED',
    });
    expect(userScopeBundleFiles(home)).toEqual([]);
  });

  it('a home that already has BMad cannot switch to another methodology — nothing moves — but can switch to none', async () => {
    const { project } = await projectService.createProject({ path: home, methodology: 'none' });
    seedBmad(home);
    const archive = path.join(home, '.hammoc', 'methodology-archive');
    const archiveBefore = fs.existsSync(archive) ? fs.readdirSync(archive, { recursive: true }).length : 0;

    await expect(projectService.buildTransitionPreview(project.projectSlug, 'grovespec')).rejects.toMatchObject({
      code: 'METHODOLOGY_HOME_REFUSED',
    });
    await expect(projectService.transitionMethodology(project.projectSlug, 'grovespec', undefined, ['.bmad-core'])).rejects.toMatchObject({
      code: 'METHODOLOGY_HOME_REFUSED',
    });
    // BMad stays in place; nothing went to the archive; GroveSpec was not installed.
    expect(fs.existsSync(path.join(home, '.bmad-core', 'core-config.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.claude', 'commands', 'BMad', 'dev.md'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.grovespec'))).toBe(false);
    expect(fs.existsSync(archive) ? fs.readdirSync(archive, { recursive: true }).length : 0).toBe(archiveBefore);

    // Taking the methodology away is the way out, and stays open.
    const preview = await projectService.buildTransitionPreview(project.projectSlug, 'none');
    const toArchive = preview.entries.filter((e) => e.defaultAction === 'archive').map((e) => e.relativePath);
    const result = await projectService.transitionMethodology(project.projectSlug, 'none', undefined, toArchive);
    expect(result.project.methodology).toBe('none');
    expect(fs.existsSync(path.join(home, '.bmad-core'))).toBe(false);

    // Bringing it back from the archive is a write to the home — refused too.
    await expect(projectService.transitionMethodology(project.projectSlug, 'bmad', undefined, [])).rejects.toMatchObject({
      code: 'METHODOLOGY_HOME_REFUSED',
    });
    expect(fs.existsSync(path.join(home, '.bmad-core'))).toBe(false);
    clearBundles(home);
  });

  it('a folder inside the home still takes its methodology', async () => {
    const inside = path.join(home, 'work', 'app');
    const created = await projectService.createProject({ path: inside, methodology: 'bmad' });
    expect(created.bmadSetupErrorCode).toBeUndefined();
    expect(created.project.methodology).toBe('bmad');
    expect(fs.existsSync(path.join(inside, '.bmad-core'))).toBe(true);
    expect(userScopeBundleFiles(home)).toEqual([]);
  });

  it("HAMMOC_HOME_OVERRIDE's root is not the home: only Hammoc's data folder moves there", async () => {
    const overrideRoot = path.join(base, 'hammoc-home');
    fs.mkdirSync(overrideRoot, { recursive: true });
    process.env.HAMMOC_HOME_OVERRIDE = overrideRoot;
    try {
      expect(await isUserHomeFolder(overrideRoot)).toBe(false);
      await expect(projectService.installMethodology(overrideRoot, 'bmad', (await projectService.getMethodologyVersions('bmad'))[0])).resolves.toBeUndefined();
      expect(fs.existsSync(path.join(overrideRoot, '.bmad-core'))).toBe(true);
    } finally {
      delete process.env.HAMMOC_HOME_OVERRIDE;
    }
  });
});
