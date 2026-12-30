/**
 * Story BS-53: an update installs into a staging folder before anything stops, and the
 * folder never outlives the check.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { stageUpdate, type NpmRunner } from '../updateStaging.js';

let base = '';

afterEach(() => {
  if (base) fs.rmSync(base, { recursive: true, force: true });
  base = '';
});

function stagingDir(): string {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'update-staging-'));
  return path.join(base, 'update-staging');
}

/** An npm that "installs" the given version of the package. */
const npmInstalling = (installedVersion: string, seen?: { args: string[]; cwd: string }[]): NpmRunner => async (args, cwd) => {
  seen?.push({ args, cwd });
  const pkg = path.join(cwd, 'node_modules', 'hammoc');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'hammoc', version: installedVersion }));
};

describe('stageUpdate (Story BS-53)', () => {
  it('installs the version into its own folder, checks it, and removes the folder', async () => {
    const dir = stagingDir();
    const seen: { args: string[]; cwd: string }[] = [];
    await stageUpdate({ name: 'hammoc', version: '2.0.2', stagingDir: dir, runNpm: npmInstalling('2.0.2', seen) });

    expect(seen).toEqual([{ args: ['install', 'hammoc@2.0.2', '--no-audit', '--no-fund', '--no-save'], cwd: dir }]);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('rejects a version npm did not install as asked', async () => {
    const dir = stagingDir();
    await expect(stageUpdate({ name: 'hammoc', version: '2.0.2', stagingDir: dir, runNpm: npmInstalling('2.0.1') }))
      .rejects.toThrow(/installed 2\.0\.1 instead of 2\.0\.2/);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('passes on what npm could not install, and leaves no folder', async () => {
    const dir = stagingDir();
    const failing: NpmRunner = async () => { throw new Error('gyp ERR! build error'); };
    await expect(stageUpdate({ name: 'hammoc', version: '2.0.2', stagingDir: dir, runNpm: failing })).rejects.toThrow('gyp ERR! build error');
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('starts from an empty folder (a leftover from an earlier staging is removed first)', async () => {
    const dir = stagingDir();
    fs.mkdirSync(path.join(dir, 'node_modules', 'hammoc'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'hammoc', 'package.json'), JSON.stringify({ version: '2.0.2' }));
    const noInstall: NpmRunner = async () => {};
    await expect(stageUpdate({ name: 'hammoc', version: '2.0.2', stagingDir: dir, runNpm: noInstall })).rejects.toThrow();
  });
});
