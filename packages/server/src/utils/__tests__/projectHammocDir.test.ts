/**
 * The project `.hammoc/` folder keeps git out of itself: a `.gitignore` holding
 * `*` is dropped in when Hammoc creates or writes the folder, and an existing
 * one is never overwritten. Real filesystem + real git in a temp dir.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureProjectHammocDir, HAMMOC_DIR_GITIGNORE } from '../projectHammocDir.js';

const git = (cwd: string, ...args: string[]) => promisify(execFile)('git', ['-C', cwd, ...args]);

describe('ensureProjectHammocDir', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-dir-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('creates the folder with an ignore file, and git then sees nothing in it', async () => {
    await git(root, 'init', '-q');
    const dir = await ensureProjectHammocDir(root);
    expect(dir).toBe(path.join(root, '.hammoc'));
    expect(await fs.readFile(path.join(dir, '.gitignore'), 'utf-8')).toBe(HAMMOC_DIR_GITIGNORE);
    await fs.mkdir(path.join(dir, 'prompt-history'), { recursive: true });
    await fs.writeFile(path.join(dir, 'prompt-history', 's.json'), '{}');
    await fs.writeFile(path.join(dir, 'settings.json'), '{}');
    const { stdout } = await git(root, 'status', '--porcelain', '--untracked-files=all');
    expect(stdout).toBe('');
  });

  it('never overwrites an ignore file the project already put there', async () => {
    await fs.mkdir(path.join(root, '.hammoc'), { recursive: true });
    await fs.writeFile(path.join(root, '.hammoc', '.gitignore'), '*\n!snippets/\n');
    await ensureProjectHammocDir(root);
    await ensureProjectHammocDir(root);
    expect(await fs.readFile(path.join(root, '.hammoc', '.gitignore'), 'utf-8')).toBe('*\n!snippets/\n');
  });
});
