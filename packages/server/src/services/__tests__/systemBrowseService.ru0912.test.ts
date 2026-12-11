/**
 * RU-09.1.2 v2 — the directory browser's writes: a case-only rename is the folder itself, not
 * an existing target (#24), and no write touches a folder a relocation is moving — into it,
 * of it, or of a folder above it (#4).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import fs from 'fs/promises';
import os from 'os';
import { systemBrowseService } from '../systemBrowseService.js';
import { relocationGate } from '../projectRelocationGate.js';

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sysbrowse-ru0912-'));
});
afterEach(async () => {
  relocationGate.resetForTests();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('systemBrowseService — RU-09.1.2 v2', () => {
  it('renames a folder by case only (#24)', async () => {
    await fs.mkdir(path.join(tmpDir, 'Research'));
    const res = await systemBrowseService.rename(path.join(tmpDir, 'Research'), 'research');
    expect(res.newPath).toBe(path.join(tmpDir, 'research'));
    expect(await fs.readdir(tmpDir)).toEqual(['research']);
  });

  it('still refuses a rename onto a different existing folder (#24)', async () => {
    await fs.mkdir(path.join(tmpDir, 'a'));
    await fs.mkdir(path.join(tmpDir, 'b'));
    await expect(systemBrowseService.rename(path.join(tmpDir, 'a'), 'b')).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
  });

  it('refuses writes into, of, and above a folder being relocated (#4)', async () => {
    const parent = path.join(tmpDir, 'parent');
    const moving = path.join(parent, 'app');
    await fs.mkdir(moving, { recursive: true });
    expect(relocationGate.enter({ relocationId: 'move-1', slugs: [], paths: [moving] })).toBe(true);

    await expect(systemBrowseService.makeDirectory(moving, 'new')).rejects.toMatchObject({ code: 'RELOCATING' });
    await expect(systemBrowseService.rename(moving, 'app2')).rejects.toMatchObject({ code: 'RELOCATING' });
    await expect(systemBrowseService.rename(parent, 'parent2')).rejects.toMatchObject({ code: 'RELOCATING' });
    expect(await fs.readdir(tmpDir)).toEqual(['parent']);
    expect(await fs.readdir(parent)).toEqual(['app']);

    relocationGate.exit('move-1');
    await expect(systemBrowseService.makeDirectory(moving, 'new')).resolves.toMatchObject({ success: true });
  });
});
