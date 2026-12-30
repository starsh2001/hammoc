/**
 * A forced GroveSpec install never lands on another installed GroveSpec version: the
 * bundle copy never overwrites a file, so 1.0 over 0.30 would leave a runtime made of
 * both (0.30's library files beside 1.0's new ones, VERSION still 0.30). Refused before
 * anything is copied; the installed version itself may still fill in a missing file.
 * Real services on a real file system, the bundles this server ships.
 */
import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { projectService } = await import('../projectService.js');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'grovespec-install-version-'));

afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe('a forced GroveSpec install over another GroveSpec version', { timeout: 120_000 }, () => {
  it('is refused before any file is copied; the same version fills in what is missing', async () => {
    const versions = await projectService.getMethodologyVersions('grovespec');
    const older = versions.find((v) => v.startsWith('0.'));
    const newer = versions.find((v) => v.startsWith('1.'));
    expect(older && newer).toBeTruthy();

    const dir = path.join(base, 'app');
    fs.mkdirSync(dir);
    const { project } = await projectService.createProject({ path: dir, methodology: 'none' });
    await projectService.installMethodologyForProject(project.projectSlug, 'grovespec', older);
    const versionFile = path.join(dir, '.grovespec', 'VERSION');
    expect(fs.readFileSync(versionFile, 'utf-8').trim()).toBe(older);
    const before = fs.readdirSync(path.join(dir, '.claude', 'skills')).sort();

    for (const version of [newer, undefined]) {
      await expect(projectService.installMethodologyForProject(project.projectSlug, 'grovespec', version, true)).rejects.toMatchObject({
        code: 'METHODOLOGY_VERSION_CONFLICT',
      });
    }
    expect(fs.readFileSync(versionFile, 'utf-8').trim()).toBe(older);
    expect(fs.readdirSync(path.join(dir, '.claude', 'skills')).sort()).toEqual(before);

    const lib = path.join(dir, '.grovespec', 'bin', 'lib', 'git.mjs');
    fs.rmSync(lib);
    await projectService.installMethodologyForProject(project.projectSlug, 'grovespec', older, true);
    expect(fs.existsSync(lib)).toBe(true);
  });
});
