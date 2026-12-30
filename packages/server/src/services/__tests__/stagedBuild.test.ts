/**
 * Story BS-53: the staged build is put in place all or nothing, and mirrors the packages'
 * own build scripts.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discardStagedBuild, hasStagedBuild, installStagedBuild, STAGED_PACKAGES } from '../stagedBuild.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

let root = '';

afterEach(() => {
  vi.restoreAllMocks();
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = '';
});

/** A checkout with `dist` (marked "old") and, unless left out, `dist.next` (marked "new"). */
function checkout(opts: { withoutNext?: string } = {}): string {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'staged-build-'));
  for (const pkg of STAGED_PACKAGES) {
    const dir = path.join(root, 'packages', pkg);
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'dist', 'mark'), 'old');
    if (opts.withoutNext !== pkg) {
      fs.mkdirSync(path.join(dir, 'dist.next'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'dist.next', 'mark'), 'new');
    }
  }
  return root;
}

const mark = (pkg: string, dir = 'dist') => fs.readFileSync(path.join(root, 'packages', pkg, dir, 'mark'), 'utf8');

describe('installStagedBuild (Story BS-53)', () => {
  it('puts every staged package in place and keeps the old build beside it', () => {
    checkout();
    installStagedBuild(root);
    for (const pkg of STAGED_PACKAGES) {
      expect(mark(pkg)).toBe('new');
      expect(mark(pkg, 'dist.prev')).toBe('old');
      expect(fs.existsSync(path.join(root, 'packages', pkg, 'dist.next'))).toBe(false);
    }
  });

  it('rollback puts the old build back and the staged one aside', () => {
    checkout();
    installStagedBuild(root).rollback();
    for (const pkg of STAGED_PACKAGES) {
      expect(mark(pkg)).toBe('old');
      expect(mark(pkg, 'dist.next')).toBe('new');
    }
  });

  it('refuses an incomplete staged build and touches nothing', () => {
    checkout({ withoutNext: 'client' });
    expect(hasStagedBuild(root)).toBe(false);
    expect(() => installStagedBuild(root)).toThrow(/no complete staged build/);
    for (const pkg of STAGED_PACKAGES) expect(mark(pkg)).toBe('old');
  });

  it('a rename that fails part way puts back what it moved', () => {
    checkout();
    const real = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith(path.join('client', 'dist.next'))) {
        throw Object.assign(new Error('EINVAL: not a busy folder'), { code: 'EINVAL' });
      }
      real(from, to);
    });
    expect(() => installStagedBuild(root)).toThrow(/could not be put in place/);
    vi.restoreAllMocks();
    for (const pkg of STAGED_PACKAGES) {
      expect(mark(pkg)).toBe('old');
      expect(mark(pkg, 'dist.next')).toBe('new');
    }
  });

  it('discard removes the staged and the swapped-out builds only', () => {
    checkout();
    installStagedBuild(root);
    fs.mkdirSync(path.join(root, 'packages', 'server', 'dist.next'));
    discardStagedBuild(root);
    for (const pkg of STAGED_PACKAGES) {
      expect(mark(pkg)).toBe('new');
      expect(fs.existsSync(path.join(root, 'packages', pkg, 'dist.prev'))).toBe(false);
      expect(fs.existsSync(path.join(root, 'packages', pkg, 'dist.next'))).toBe(false);
    }
  });
});

describe('the staged build mirrors the packages\' build scripts', () => {
  // buildStaged runs these steps itself (into dist.next). A change to a build script must be
  // made there too — this pins the scripts it mirrors.
  it.each([
    ['shared', 'tsc'],
    ['server', 'tsc && node -e "require(\'fs\').cpSync(\'src/locales\',\'dist/locales\',{recursive:true});require(\'fs\').cpSync(\'src/snippets\',\'dist/snippets\',{recursive:true})"'],
    ['client', 'tsc && vite build'],
  ])('%s', (pkg, script) => {
    const json = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'packages', pkg, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
    expect(json.scripts?.build).toBe(script);
  });

  it('and no other workspace builds', () => {
    const builds = fs.readdirSync(path.join(REPO_ROOT, 'packages'))
      .filter((dir) => {
        const file = path.join(REPO_ROOT, 'packages', dir, 'package.json');
        return fs.existsSync(file) && !!(JSON.parse(fs.readFileSync(file, 'utf8')) as { scripts?: Record<string, string> }).scripts?.build;
      })
      .sort();
    expect(builds).toEqual([...STAGED_PACKAGES].sort());
  });
});
