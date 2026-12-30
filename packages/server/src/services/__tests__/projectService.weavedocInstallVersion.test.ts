/**
 * Story BS-54 — a forced WeaveDoc install never lands on another installed WeaveDoc
 * version: the bundle copy never overwrites a file, so the new bundle over an older
 * runtime would leave a runtime made of both (the old library files and VERSION beside
 * the new ones). Refused before anything is copied — the upgrade is the way — while the
 * installed version itself may still fill in a missing file. Real services on a real
 * file system, the bundle this server ships.
 */
import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { projectService } = await import('../projectService.js');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'weavedoc-install-version-'));

afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe('a forced WeaveDoc install over another WeaveDoc version', { timeout: 120_000 }, () => {
  it('is refused before any file is copied; the same version fills in what is missing', async () => {
    const [bundled] = await projectService.getMethodologyVersions('weavedoc');
    expect(bundled).toBeTruthy();

    const dir = path.join(base, 'mine');
    fs.mkdirSync(dir);
    const { project } = await projectService.createProject({ path: dir, methodology: 'none' });
    await projectService.installMethodologyForProject(project.projectSlug, 'weavedoc', bundled);
    const versionFile = path.join(dir, '.weavedoc', 'VERSION');
    fs.writeFileSync(versionFile, '0.12.7\n');
    const formats = path.join(dir, '.weavedoc', 'FORMATS.md');
    fs.writeFileSync(formats, 'the 0.12.7 contract\n');

    for (const version of [bundled, undefined]) {
      await expect(projectService.installMethodologyForProject(project.projectSlug, 'weavedoc', version, true)).rejects.toMatchObject({
        code: 'METHODOLOGY_VERSION_CONFLICT',
      });
    }
    expect(fs.readFileSync(versionFile, 'utf-8')).toBe('0.12.7\n');
    expect(fs.readFileSync(formats, 'utf-8')).toBe('the 0.12.7 contract\n');

    fs.writeFileSync(versionFile, `${bundled}\n`);
    const lib = path.join(dir, '.weavedoc', 'bin', 'lib', 'mine.mjs');
    fs.rmSync(lib);
    await projectService.installMethodologyForProject(project.projectSlug, 'weavedoc', bundled, true);
    expect(fs.existsSync(lib)).toBe(true);
  });
});
