/**
 * File System Service Tests
 * Uses real temporary directories for file I/O testing.
 * [Source: Story 11.1 - Task 7.3]
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import fs from 'fs/promises';
import os from 'os';
import { fileSystemService, isValidEntryName } from '../fileSystemService.js';

// A small large-file threshold for the large-file cases (the real one is a user setting)
const LARGE_AT = 1024;

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-service-test-'));

  // Create test file structure
  await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(tmpDir, 'src', 'index.ts'), 'console.log("hello");');
  await fs.writeFile(path.join(tmpDir, 'readme.md'), '# Test Project\n\nSome content here.');
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('fileSystemService.readFile', () => {
  // TC-FS1: Normal text file read
  it('reads text file with correct response fields', async () => {
    const result = await fileSystemService.readFile(tmpDir, 'src/index.ts');

    expect(result.content).toBe('console.log("hello");');
    expect(result.isBinary).toBe(false);
    expect(result.isLarge).toBe(false);
    expect(result.size).toBeGreaterThan(0);
    expect(result.mimeType).toBe('text/typescript');
  });

  // TC-FS2: Binary file read returns content=null, isBinary=true
  it('returns metadata only for binary file', async () => {
    const binaryPath = path.join(tmpDir, 'image.png');
    const buffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xd8]);
    await fs.writeFile(binaryPath, buffer);

    const result = await fileSystemService.readFile(tmpDir, 'image.png');

    expect(result.content).toBeNull();
    expect(result.isBinary).toBe(true);
    expect(result.isLarge).toBe(false);
    expect(result.size).toBe(buffer.length);
    expect(result.mimeType).toBe('image/png');
  });

  // TC-FS3: a large text file is never cut — metadata only until asked for in full
  it('answers a large text file with metadata only, and the whole text when asked in full', async () => {
    const largePath = path.join(tmpDir, 'large.txt');
    const content = 'A'.repeat(LARGE_AT) + 'TAIL';
    await fs.writeFile(largePath, content);

    const result = await fileSystemService.readFile(tmpDir, 'large.txt', { largeAtBytes: LARGE_AT });
    expect(result).toMatchObject({ isBinary: false, isLarge: true, content: null, size: content.length });
    expect(result.version).toBeUndefined();

    const full = await fileSystemService.readFile(tmpDir, 'large.txt', { largeAtBytes: LARGE_AT, full: true });
    expect(full).toMatchObject({ isBinary: false, isLarge: false, content, version: expect.any(String) });
  });

  it('reads a text file over the old 1MB cut whole, and never calls a file large without a threshold', async () => {
    const content = 'B'.repeat(1024 * 1024 + 100) + 'TAIL';
    await fs.writeFile(path.join(tmpDir, 'mid.txt'), content);
    expect(await fileSystemService.readFile(tmpDir, 'mid.txt', { largeAtBytes: 5 * 1024 * 1024 })).toMatchObject({ isLarge: false, content });
    expect(await fileSystemService.readFile(tmpDir, 'mid.txt', { largeAtBytes: 0 })).toMatchObject({ isLarge: false, content });
    expect(await fileSystemService.readFile(tmpDir, 'mid.txt')).toMatchObject({ isLarge: false, content });
  });

  // TC-FS8: Empty file (0 bytes) reads successfully with empty content
  it('reads empty file (0 bytes) correctly', async () => {
    const emptyPath = path.join(tmpDir, 'empty.txt');
    await fs.writeFile(emptyPath, '');

    const result = await fileSystemService.readFile(tmpDir, 'empty.txt');

    expect(result.content).toBe('');
    expect(result.isBinary).toBe(false);
    expect(result.isLarge).toBe(false);
    expect(result.size).toBe(0);
    expect(result.mimeType).toBe('text/plain');
  });

  // TC-FS4: Non-existent file throws FILE_NOT_FOUND
  it('throws FILE_NOT_FOUND for non-existent file', async () => {
    try {
      await fileSystemService.readFile(tmpDir, 'nonexistent.txt');
      expect.fail('Should have thrown');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('FILE_NOT_FOUND');
    }
  });

  it('reads files outside the project root (read access is unrestricted)', async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-service-outside-'));
    try {
      const outsidePath = path.join(outsideDir, 'note.txt');
      await fs.writeFile(outsidePath, 'outside content');

      const result = await fileSystemService.readFile(tmpDir, outsidePath);
      expect(result.content).toBe('outside content');
      // Readable, not saveable (writes take only the project's own files): said up front.
      expect(result.readOnly).toBe(true);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('fileSystemService.listDirectory', () => {
  // TC-FS5: Directory listing returns entries
  it('lists directory with correct entry fields', async () => {
    const result = await fileSystemService.listDirectory(tmpDir, '.');

    expect(result.path).toBe('.');
    expect(result.entries).toBeInstanceOf(Array);
    expect(result.entries.length).toBeGreaterThan(0);

    // Find the 'src' directory entry
    const srcEntry = result.entries.find((e) => e.name === 'src');
    expect(srcEntry).toBeDefined();
    expect(srcEntry!.type).toBe('directory');
    expect(srcEntry!.size).toBe(0);
    expect(srcEntry!.modifiedAt).toBeTruthy();

    // Find the 'readme.md' file entry
    const readmeEntry = result.entries.find((e) => e.name === 'readme.md');
    expect(readmeEntry).toBeDefined();
    expect(readmeEntry!.type).toBe('file');
    expect(readmeEntry!.size).toBeGreaterThan(0);
    expect(readmeEntry!.modifiedAt).toBeTruthy();
    // Verify modifiedAt is ISO 8601
    expect(new Date(readmeEntry!.modifiedAt).toISOString()).toBe(readmeEntry!.modifiedAt);
  });

  it('lists subdirectory contents', async () => {
    const result = await fileSystemService.listDirectory(tmpDir, 'src');

    expect(result.path).toBe('src');
    const indexEntry = result.entries.find((e) => e.name === 'index.ts');
    expect(indexEntry).toBeDefined();
    expect(indexEntry!.type).toBe('file');
  });

  // TC-FS6: Non-existent directory throws DIRECTORY_NOT_FOUND
  it('throws DIRECTORY_NOT_FOUND for non-existent directory', async () => {
    try {
      await fileSystemService.listDirectory(tmpDir, 'nonexistent-dir');
      expect.fail('Should have thrown');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('DIRECTORY_NOT_FOUND');
    }
  });

  // TC-FS7: File path as directory throws NOT_A_DIRECTORY
  it('throws NOT_A_DIRECTORY when path is a file', async () => {
    try {
      await fileSystemService.listDirectory(tmpDir, 'readme.md');
      expect.fail('Should have thrown');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('NOT_A_DIRECTORY');
    }
  });
});

describe('fileSystemService.writeFile', () => {
  // TC-WR1: Normal file write
  it('writes file and returns success with size', async () => {
    const content = 'Hello, World!';
    const result = await fileSystemService.writeFile(tmpDir, 'src/newfile.ts', content);

    expect(result.success).toBe(true);
    expect(result.size).toBeGreaterThan(0);

    // Verify content was written
    const written = await fs.readFile(path.join(tmpDir, 'src', 'newfile.ts'), 'utf-8');
    expect(written).toBe(content);
  });

  // TC-WR2: Overwrite existing file
  it('overwrites existing file content', async () => {
    const newContent = 'console.log("updated");';
    const result = await fileSystemService.writeFile(tmpDir, 'src/index.ts', newContent);

    expect(result.success).toBe(true);

    const written = await fs.readFile(path.join(tmpDir, 'src', 'index.ts'), 'utf-8');
    expect(written).toBe(newContent);
  });

  // TC-WR3: Parent directory not found
  it('throws PARENT_NOT_FOUND when parent directory does not exist', async () => {
    try {
      await fileSystemService.writeFile(tmpDir, 'nonexistent/dir/file.ts', 'content');
      expect.fail('Should have thrown');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('PARENT_NOT_FOUND');
    }
  });

  // TC-WR4: Empty string content writes 0-byte file
  it('writes empty string content as 0-byte file', async () => {
    const result = await fileSystemService.writeFile(tmpDir, 'src/empty.ts', '');

    expect(result.success).toBe(true);
    expect(result.size).toBe(0);

    const written = await fs.readFile(path.join(tmpDir, 'src', 'empty.ts'), 'utf-8');
    expect(written).toBe('');
  });
});

describe('fileSystemService.createEntry', () => {
  // TC-CR1: Create empty file
  it('creates empty file', async () => {
    const result = await fileSystemService.createEntry(tmpDir, 'src/newfile.ts', 'file');

    expect(result.success).toBe(true);
    expect(result.type).toBe('file');
    expect(result.path).toBe('src/newfile.ts');

    const stat = await fs.stat(path.join(tmpDir, 'src', 'newfile.ts'));
    expect(stat.isFile()).toBe(true);
    expect(stat.size).toBe(0);
  });

  // TC-CR2: Create directory
  it('creates directory', async () => {
    const result = await fileSystemService.createEntry(tmpDir, 'src/components', 'directory');

    expect(result.success).toBe(true);
    expect(result.type).toBe('directory');
    expect(result.path).toBe('src/components');

    const stat = await fs.stat(path.join(tmpDir, 'src', 'components'));
    expect(stat.isDirectory()).toBe(true);
  });

  // TC-CR3: Already exists
  it('throws FILE_ALREADY_EXISTS when path already exists', async () => {
    try {
      await fileSystemService.createEntry(tmpDir, 'src/index.ts', 'file');
      expect.fail('Should have thrown');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('FILE_ALREADY_EXISTS');
    }
  });

  // TC-CR4: Parent directory not found
  it('throws PARENT_NOT_FOUND when parent directory does not exist', async () => {
    try {
      await fileSystemService.createEntry(tmpDir, 'nonexistent/dir/file.ts', 'file');
      expect.fail('Should have thrown');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('PARENT_NOT_FOUND');
    }
  });
});

describe('fileSystemService.deleteEntry', () => {
  // TC-DE1: Delete file
  it('deletes a file', async () => {
    const result = await fileSystemService.deleteEntry(tmpDir, 'readme.md');

    expect(result.success).toBe(true);
    expect(result.path).toBe('readme.md');

    // Verify file is gone
    try {
      await fs.stat(path.join(tmpDir, 'readme.md'));
      expect.fail('File should have been deleted');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('ENOENT');
    }
  });

  // TC-DE2: Delete directory recursively
  it('deletes a directory recursively', async () => {
    const result = await fileSystemService.deleteEntry(tmpDir, 'src');

    expect(result.success).toBe(true);
    expect(result.path).toBe('src');

    try {
      await fs.stat(path.join(tmpDir, 'src'));
      expect.fail('Directory should have been deleted');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('ENOENT');
    }
  });

  // TC-DE3: Non-existent file
  it('throws FILE_NOT_FOUND for non-existent file', async () => {
    try {
      await fileSystemService.deleteEntry(tmpDir, 'nonexistent.txt');
      expect.fail('Should have thrown');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('FILE_NOT_FOUND');
    }
  });

  // TC-DE4: Protected path without force
  it('throws PROTECTED_PATH for .git without force', async () => {
    await fs.mkdir(path.join(tmpDir, '.git'));
    await fs.writeFile(path.join(tmpDir, '.git', 'config'), 'test');

    try {
      await fileSystemService.deleteEntry(tmpDir, '.git', false);
      expect.fail('Should have thrown');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('PROTECTED_PATH');
    }
  });

  // TC-DE5: Protected path with force
  it('deletes .git directory with force=true', async () => {
    await fs.mkdir(path.join(tmpDir, '.git'));
    await fs.writeFile(path.join(tmpDir, '.git', 'config'), 'test');

    const result = await fileSystemService.deleteEntry(tmpDir, '.git', true);

    expect(result.success).toBe(true);
    expect(result.path).toBe('.git');
  });

  // TC-DE6: Protected sub-path without force
  it('throws PROTECTED_PATH for .git/config without force', async () => {
    await fs.mkdir(path.join(tmpDir, '.git'));
    await fs.writeFile(path.join(tmpDir, '.git', 'config'), 'test');

    try {
      await fileSystemService.deleteEntry(tmpDir, '.git/config', false);
      expect.fail('Should have thrown');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('PROTECTED_PATH');
    }
  });
});

describe('fileSystemService.renameEntry', () => {
  // TC-RN1: Rename file
  it('renames a file', async () => {
    const result = await fileSystemService.renameEntry(tmpDir, 'readme.md', 'docs.md');

    expect(result.success).toBe(true);
    expect(result.oldPath).toBe('readme.md');
    expect(result.newPath).toBe('docs.md');

    // Verify rename
    const stat = await fs.stat(path.join(tmpDir, 'docs.md'));
    expect(stat.isFile()).toBe(true);

    // Verify old file is gone
    try {
      await fs.stat(path.join(tmpDir, 'readme.md'));
      expect.fail('Old file should not exist');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('ENOENT');
    }
  });

  // TC-RN2: Target already exists
  it('throws RENAME_TARGET_EXISTS when target already exists', async () => {
    try {
      await fileSystemService.renameEntry(tmpDir, 'readme.md', 'src/index.ts');
      expect.fail('Should have thrown');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('RENAME_TARGET_EXISTS');
    }
  });

  // TC-RN3: Source not found
  it('throws FILE_NOT_FOUND when source does not exist', async () => {
    try {
      await fileSystemService.renameEntry(tmpDir, 'nonexistent.txt', 'new.txt');
      expect.fail('Should have thrown');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('FILE_NOT_FOUND');
    }
  });

  // TC-RN4: Target parent directory not found
  it('throws PARENT_NOT_FOUND when target parent does not exist', async () => {
    try {
      await fileSystemService.renameEntry(tmpDir, 'readme.md', 'nonexistent/dir/readme.md');
      expect.fail('Should have thrown');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('PARENT_NOT_FOUND');
    }
  });

  // TC-RN5: Path traversal on newPath
  it('throws PATH_TRAVERSAL for traversal attempt on newPath', async () => {
    try {
      await fileSystemService.renameEntry(tmpDir, 'readme.md', '../../../etc/evil');
      expect.fail('Should have thrown');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('PATH_TRAVERSAL');
    }
  });
});

describe('fileSystemService.searchFiles', () => {
  // Baseline: a reachable match is found once.
  it('returns matches by case-insensitive name substring', async () => {
    const result = await fileSystemService.searchFiles(tmpDir, 'readme');
    const paths = result.results.map(r => r.path).sort();
    expect(paths).toContain('readme.md');
    expect(result.query).toBe('readme');
  });

  // Cycle guard: a symlink that points back at the project root must not
  // produce duplicate entries or blow past maxResults.
  //
  // Before the realpath-keyed visited set was added, this shape yielded
  // ~96 duplicates of the same 3 files (`loop/loop/loop/.../readme.md`, etc.)
  // because fs.stat follows the symlink and the recursion only stopped when
  // the OS finally refused the path length.
  it('breaks symlink cycles and reports each target only once', async () => {
    // Symlinks require admin/developer mode on Windows — use 'junction' which
    // does not, and is functionally equivalent for directory targets.
    const loopPath = path.join(tmpDir, 'loop');
    try {
      await fs.symlink(tmpDir, loopPath, 'junction');
    } catch (err) {
      // Skip the test when the runner can't create symlinks (restricted CI).
      if ((err as NodeJS.ErrnoException).code === 'EPERM') return;
      throw err;
    }

    const result = await fileSystemService.searchFiles(tmpDir, 'readme');

    // Before the fix: > 1 because every loop/loop/... path matched.
    // After the fix: exactly one hit for the real readme.md.
    const readmeHits = result.results.filter(r => r.name === 'readme.md');
    expect(readmeHits.length).toBe(1);

    // And no path should contain 'loop/loop' — that only happens when the
    // recursion re-entered the cycle at least twice.
    const cycled = result.results.filter(r => r.path.includes('loop/loop'));
    expect(cycled.length).toBe(0);
  });
});

// RU-12.1.1 v2 verdict findings — each case fails on the code before the fix.
describe('fileSystemService — RU-12.1.1 v2 findings', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // #1: the grid's background menu sent '.', and the root passed every check.
  it('#1 never deletes the project root, even with force', async () => {
    for (const force of [false, true]) {
      await expect(fileSystemService.deleteEntry(tmpDir, '.', force)).rejects.toMatchObject({ code: 'PROTECTED_PATH' });
      await expect(fileSystemService.deleteEntry(tmpDir, 'src/..', force)).rejects.toMatchObject({ code: 'PROTECTED_PATH' });
    }
    await expect(fs.readFile(path.join(tmpDir, 'readme.md'), 'utf-8')).resolves.toContain('# Test Project');
  });

  // #10: a save that fails mid-write must leave the original on disk.
  it('#10 a failed save leaves the original file intact and no temp file behind', async () => {
    const target = path.join(tmpDir, 'readme.md');
    const realWriteFile = fs.writeFile.bind(fs);
    vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
      // The disk fills up after a few bytes.
      await realWriteFile(file as string, String(data).slice(0, 3), options as Parameters<typeof fs.writeFile>[2]);
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });

    await expect(fileSystemService.writeFile(tmpDir, 'readme.md', 'a brand new body')).rejects.toMatchObject({ code: 'FS_WRITE_ERROR' });
    vi.restoreAllMocks();

    expect(await fs.readFile(target, 'utf-8')).toBe('# Test Project\n\nSome content here.');
    expect((await fs.readdir(tmpDir)).sort()).toEqual(['readme.md', 'src']);
  });

  it('#10 a save still replaces the content and keeps a hard-linked file shared', async () => {
    const target = path.join(tmpDir, 'readme.md');
    const twin = path.join(tmpDir, 'twin.md');
    await fs.link(target, twin);

    await fileSystemService.writeFile(tmpDir, 'readme.md', 'v2');

    expect(await fs.readFile(target, 'utf-8')).toBe('v2');
    expect(await fs.readFile(twin, 'utf-8')).toBe('v2');
  });

  // 신규-1 (verify v2): the replace-by-rename save must not hand the file to the server's user.
  async function statWithOwner(target: string, uid: number, gid: number) {
    const realStat = fs.stat.bind(fs);
    const real = await fs.realpath(target); // the save stats the file at its real path
    return vi.spyOn(fs, 'stat').mockImplementation(async (p, opts) => {
      const stats = await realStat(p as string, opts as never);
      if (path.resolve(p as string) === real) Object.assign(stats, { uid, gid });
      return stats;
    });
  }

  it('#10 a save keeps the owner and group of a file the server can hand back', async () => {
    const target = path.join(tmpDir, 'readme.md');
    await statWithOwner(target, 4242, 4343);
    const chown = vi.spyOn(fs, 'chown').mockResolvedValue(undefined);

    await fileSystemService.writeFile(tmpDir, 'readme.md', 'v2');

    expect(chown).toHaveBeenCalledWith(expect.stringMatching(/hammoc-save~$/), 4242, 4343);
    expect(await fs.readFile(target, 'utf-8')).toBe('v2');
  });

  it('#10 a save writes in place when the server cannot give the file back to its owner', async () => {
    const target = path.join(tmpDir, 'readme.md');
    await statWithOwner(target, 4242, 4343);
    vi.spyOn(fs, 'chown').mockRejectedValue(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }));
    const rename = vi.spyOn(fs, 'rename');

    await fileSystemService.writeFile(tmpDir, 'readme.md', 'v2');

    expect(rename).not.toHaveBeenCalled();
    expect(await fs.readFile(target, 'utf-8')).toBe('v2');
    expect((await fs.readdir(tmpDir)).sort()).toEqual(['readme.md', 'src']);
  });

  it('#10 a writable file in a folder that refuses new files still saves', async () => {
    const target = path.join(tmpDir, 'readme.md');
    const realWriteFile = fs.writeFile.bind(fs);
    vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
      if (String(file).endsWith('hammoc-save~')) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return realWriteFile(file as string, data as string, options as Parameters<typeof fs.writeFile>[2]);
    });

    await fileSystemService.writeFile(tmpDir, 'readme.md', 'v2');

    expect(await fs.readFile(target, 'utf-8')).toBe('v2');
  });

  // #11: an entry that appears between the existence check and the write.
  it('#11 creating a file never truncates one that appeared after the check', async () => {
    const target = path.join(tmpDir, 'late.txt');
    await fs.writeFile(target, 'written by someone else');
    const realStat = fs.stat.bind(fs);
    let hidden = false;
    vi.spyOn(fs, 'stat').mockImplementation(async (p, opts) => {
      if (!hidden && path.resolve(p as string) === path.resolve(target)) {
        hidden = true; // the check runs a moment before the other writer
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return realStat(p as string, opts as never);
    });

    await expect(fileSystemService.createEntry(tmpDir, 'late.txt', 'file')).rejects.toMatchObject({ code: 'FILE_ALREADY_EXISTS' });
    vi.restoreAllMocks();
    expect(await fs.readFile(target, 'utf-8')).toBe('written by someone else');
  });

  it('#11 two renames onto the same name: one wins, the other is refused, nothing is lost', async () => {
    await fs.writeFile(path.join(tmpDir, 'a.txt'), 'A');
    await fs.writeFile(path.join(tmpDir, 'b.txt'), 'B');

    const results = await Promise.allSettled([
      fileSystemService.renameEntry(tmpDir, 'a.txt', 'c.txt'),
      fileSystemService.renameEntry(tmpDir, 'b.txt', 'c.txt'),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ code: 'RENAME_TARGET_EXISTS' });
    const left = await Promise.all(['a.txt', 'b.txt', 'c.txt'].map((n) => fs.readFile(path.join(tmpDir, n), 'utf-8').catch(() => null)));
    expect(left.filter((c) => c !== null).sort()).toEqual(['A', 'B']);
  });

  // #12: two saves carrying the same last-seen mtime.
  it('#12 of two concurrent saves from the same version, only one succeeds', async () => {
    const target = path.join(tmpDir, 'readme.md');
    const past = new Date('2026-01-01T00:00:00.000Z');
    await fs.utimes(target, past, past);
    const seen = (await fs.stat(target)).mtime.toISOString();

    const results = await Promise.allSettled([
      fileSystemService.writeFile(tmpDir, 'readme.md', 'from screen one', { expectedMtime: seen }),
      fileSystemService.writeFile(tmpDir, 'readme.md', 'from screen two', { expectedMtime: seen }),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ code: 'STALE_WRITE' });
  });

  // #13: only meaningful where the filesystem ignores case.
  it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
    '#13 renames a file to a different case of the same name',
    async () => {
      const result = await fileSystemService.renameEntry(tmpDir, 'readme.md', 'README.md');
      expect(result.newPath).toBe('README.md');
      expect(await fs.readdir(tmpDir)).toContain('README.md');
      expect(await fs.readdir(tmpDir)).not.toContain('readme.md');
    },
  );

  it('#13 still refuses a rename onto a different existing file', async () => {
    await fs.writeFile(path.join(tmpDir, 'other.md'), 'other');
    await expect(fileSystemService.renameEntry(tmpDir, 'readme.md', 'other.md')).rejects.toMatchObject({ code: 'RENAME_TARGET_EXISTS' });
  });

  // #14: a dangling link in a copied folder made the whole copy fail.
  it('#14 copies a folder that holds a link whose target is gone', async () => {
    const gone = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-service-gone-'));
    try {
      await fs.symlink(gone, path.join(tmpDir, 'src', 'dead'), 'junction');
    } catch (err) {
      await fs.rm(gone, { recursive: true, force: true });
      if ((err as NodeJS.ErrnoException).code === 'EPERM') return;
      throw err;
    }
    await fs.rm(gone, { recursive: true, force: true });

    await fileSystemService.copyEntry(tmpDir, 'src', 'src-copy');

    // The link pointed outside the project, so it is left out; the rest is copied.
    expect(await fs.readFile(path.join(tmpDir, 'src-copy', 'index.ts'), 'utf-8')).toBe('console.log("hello");');
    expect(await fs.readdir(path.join(tmpDir, 'src-copy'))).toEqual(['index.ts']);
  });

  // #14: the root compared as registered, link targets as real paths. Copying a
  // link needs symlink privilege, which a plain Windows account lacks — skipped there.
  it('#14 keeps an inner link when the project is registered under another spelling', async () => {
    const alias = `${tmpDir}-alias`;
    try {
      await fs.symlink(path.join(tmpDir, 'src'), path.join(tmpDir, 'probe'), 'dir');
      await fs.unlink(path.join(tmpDir, 'probe'));
      await fs.symlink(tmpDir, alias, 'dir');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') return;
      throw err;
    }
    try {
      await fs.mkdir(path.join(tmpDir, 'pkg'));
      await fs.symlink(path.join(tmpDir, 'src'), path.join(tmpDir, 'pkg', 'src-link'), 'dir');

      await fileSystemService.copyEntry(alias, 'pkg', 'pkg-copy');

      expect(await fs.readdir(path.join(tmpDir, 'pkg-copy'))).toEqual(['src-link']);
    } finally {
      await fs.unlink(alias).catch(() => {});
    }
  });

  // #20: a search nobody waits for any more stops walking.
  it('#20 stops searching once the caller aborts', async () => {
    const abort = new AbortController();
    abort.abort();
    const result = await fileSystemService.searchFiles(tmpDir, 'index', 100, false, abort.signal);
    expect(result.results).toEqual([]);
  });

  // #23: names that are streams or devices on a Windows server.
  it('#23 knows which names cannot be files on a Windows server', () => {
    for (const name of ['notes:v2.txt', 'a?b', 'a*b', 'a|b', 'a"b', 'a<b>', 'CON', 'nul.txt', 'com1.log', 'tab\there']) {
      expect(isValidEntryName(name, 'win32')).toBe(false);
    }
    for (const name of ['notes-v2.txt', 'console.txt', 'nullable.ts', '.env', 'CONTRIBUTING.md']) {
      expect(isValidEntryName(name, 'win32')).toBe(true);
    }
    expect(isValidEntryName('notes:v2.txt', 'linux')).toBe(true);
    expect(isValidEntryName('..', 'linux')).toBe(false);
  });

  it.runIf(process.platform === 'win32')('#23 refuses an upload whose name would become a hidden stream', async () => {
    const temp = path.join(tmpDir, 'multer-temp');
    await fs.writeFile(temp, 'secret notes');

    await expect(
      fileSystemService.uploadFiles(tmpDir, 'src', [{ originalname: 'notes:v2.txt', path: temp, size: 12 }]),
    ).rejects.toMatchObject({ code: 'INVALID_FILE_NAME' });
    await expect(
      fileSystemService.createEntry(tmpDir, 'src/a:b', 'file'),
    ).rejects.toMatchObject({ code: 'INVALID_FILE_NAME' });
    expect(await fs.readdir(path.join(tmpDir, 'src'))).toEqual(['index.ts']);
  });

  // #30: a trailing dot or space survives on disk but no ordinary Win32 path can reach it.
  it('#30 refuses names ending in a dot or space and device names with a space on a Windows server only', () => {
    const refused = ['trail.', 'trail ', 'a..', '...', 'CON ', 'nul .txt', 'con .log', ' '];
    for (const name of refused) {
      expect(isValidEntryName(name, 'win32')).toBe(false);
      expect(isValidEntryName(name, 'linux')).toBe(true);
    }
    for (const name of ['.env', 'a.b', 'foo. bar', 'console.txt', 'nullable.ts', 'CONTRIBUTING.md', 'com1x.log']) {
      expect(isValidEntryName(name, 'win32')).toBe(true);
    }
  });

  it.runIf(process.platform === 'win32')('#30 every way of making an entry refuses a name Windows tools cannot reach', async () => {
    const temp = path.join(tmpDir, 'multer-temp');
    await fs.writeFile(temp, 'uploaded');
    const before = await fs.readdir(path.join(tmpDir, 'src'));
    const refused = { code: 'INVALID_FILE_NAME' };

    await expect(fileSystemService.createEntry(tmpDir, 'src/notes.', 'file')).rejects.toMatchObject(refused);
    await expect(fileSystemService.createEntry(tmpDir, 'src/dirdot.', 'directory')).rejects.toMatchObject(refused);
    await expect(fileSystemService.createEntry(tmpDir, 'src/nul .txt', 'file')).rejects.toMatchObject(refused);
    await expect(fileSystemService.renameEntry(tmpDir, 'readme.md', 'src/renamed.')).rejects.toMatchObject(refused);
    await expect(
      fileSystemService.uploadFiles(tmpDir, 'src', [{ originalname: 'up ', path: temp, size: 8 }]),
    ).rejects.toMatchObject(refused);
    await expect(fileSystemService.copyEntry(tmpDir, 'readme.md', 'src/cp.')).rejects.toMatchObject(refused);
    await expect(fileSystemService.copyEntry(tmpDir, 'readme.md', 'src/cp:stream')).rejects.toMatchObject(refused);
    await expect(fileSystemService.writeFile(tmpDir, 'src/wr.', 'x')).rejects.toMatchObject(refused);
    await expect(fileSystemService.writeFile(tmpDir, 'src/wr:stream', 'x')).rejects.toMatchObject(refused);
    await expect(fileSystemService.writeFile(tmpDir, 'src/index.ts:stream', 'x')).rejects.toMatchObject(refused);

    expect(await fs.readdir(path.join(tmpDir, 'src'))).toEqual(before);
  });

  it.runIf(process.platform === 'win32')('#30 an entry already on disk under such a name can still be saved, renamed and deleted', async () => {
    await fs.writeFile(path.join(tmpDir, 'saved.'), 'old');
    await fs.writeFile(path.join(tmpDir, 'moved.'), 'keep');
    await fs.writeFile(path.join(tmpDir, 'gone.'), 'bye');
    await fs.mkdir(path.join(tmpDir, 'dirdot.'));
    await fs.writeFile(path.join(tmpDir, 'dirdot.', 'inner.txt'), 'inner');

    await fileSystemService.writeFile(tmpDir, 'saved.', 'new');
    expect((await fileSystemService.readFile(tmpDir, 'saved.')).content).toBe('new');

    await fileSystemService.renameEntry(tmpDir, 'moved.', 'moved.txt');
    expect(await fs.readFile(path.join(tmpDir, 'moved.txt'), 'utf-8')).toBe('keep');

    await fileSystemService.deleteEntry(tmpDir, 'gone.');
    await fileSystemService.deleteEntry(tmpDir, 'dirdot.', true);
    const names = await fs.readdir(tmpDir);
    expect(names).not.toContain('gone.');
    expect(names).not.toContain('dirdot.');
  });
});

// RU-15.1 v2 #3 (hole 2): on a coarse-mtime volume (FAT32 / exFAT 2 s, some SMB)
// an external write in the same tick keeps the mtime, and the mtime-only check
// let the editor's save overwrite it. Each case fails on the code before the fix.
describe('fileSystemService — RU-15.1 v2 #3 content version guard', () => {
  it('RU-15.1 v2 #3 a write that kept the mtime is refused by the content version the editor read', async () => {
    const target = path.join(tmpDir, 'readme.md');
    const read = await fileSystemService.readFile(tmpDir, 'readme.md');
    expect(read.version).toEqual(expect.any(String));
    const before = await fs.stat(target);

    await fs.writeFile(target, 'written by another tool');
    await fs.utimes(target, before.atime, before.mtime); // the coarse clock shows the same tick
    expect((await fs.stat(target)).mtime.toISOString()).toBe(read.mtime);
    const theirs = (await fileSystemService.readFile(tmpDir, 'readme.md')).version;
    expect(theirs).not.toBe(read.version);

    await expect(
      fileSystemService.writeFile(tmpDir, 'readme.md', 'from the editor', { expectedMtime: read.mtime, expectedVersion: read.version }),
    ).rejects.toMatchObject({ code: 'STALE_WRITE', currentMtime: read.mtime, currentVersion: theirs });
    expect(await fs.readFile(target, 'utf-8')).toBe('written by another tool');
  });

  it('RU-15.1 v2 #3 read and write name the same version, and a save on the written version goes through', async () => {
    const read = await fileSystemService.readFile(tmpDir, 'readme.md');
    const written = await fileSystemService.writeFile(tmpDir, 'readme.md', 'v2 ✓', { expectedMtime: read.mtime, expectedVersion: read.version });
    expect(written.version).toEqual(expect.any(String));
    expect(written.version).not.toBe(read.version);
    expect((await fileSystemService.readFile(tmpDir, 'readme.md')).version).toBe(written.version);

    await expect(
      fileSystemService.writeFile(tmpDir, 'readme.md', 'v3', { expectedMtime: written.mtime, expectedVersion: written.version }),
    ).resolves.toMatchObject({ success: true });
    expect(await fs.readFile(path.join(tmpDir, 'readme.md'), 'utf-8')).toBe('v3');
  });

  it('RU-15.1 v2 #3 a caller without a version keeps the mtime comparison', async () => {
    const target = path.join(tmpDir, 'readme.md');
    const read = await fileSystemService.readFile(tmpDir, 'readme.md');
    const before = await fs.stat(target);
    await fs.writeFile(target, 'written by another tool');
    await fs.utimes(target, before.atime, before.mtime);
    // Same mtime, no version: the older contract cannot tell, and does not refuse.
    await expect(fileSystemService.writeFile(tmpDir, 'readme.md', 'older client', { expectedMtime: read.mtime })).resolves.toMatchObject({ success: true });

    const past = new Date('2026-01-01T00:00:00.000Z');
    await fs.utimes(target, past, past);
    await expect(fileSystemService.writeFile(tmpDir, 'readme.md', 'older client', { expectedMtime: read.mtime })).rejects.toMatchObject({ code: 'STALE_WRITE' });
  });

  it('RU-15.1 v2 #3 a file deleted since the read is stale, and binary or large reads carry no version', async () => {
    const read = await fileSystemService.readFile(tmpDir, 'readme.md');
    await fs.rm(path.join(tmpDir, 'readme.md'));
    await expect(
      fileSystemService.writeFile(tmpDir, 'readme.md', 'x', { expectedVersion: read.version }),
    ).rejects.toMatchObject({ code: 'STALE_WRITE', currentMtime: '' });

    await fs.writeFile(path.join(tmpDir, 'large.txt'), 'A'.repeat(LARGE_AT + 100));
    expect((await fileSystemService.readFile(tmpDir, 'large.txt', { largeAtBytes: LARGE_AT })).version).toBeUndefined();
    await fs.writeFile(path.join(tmpDir, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d]));
    expect((await fileSystemService.readFile(tmpDir, 'image.png')).version).toBeUndefined();
  });
});

// RU-12.1.1 v2 #7 — link policy (owner decision 2026-10-27): a link inside the
// project whose real location is outside it is neither followed nor offered.
describe('fileSystemService link policy (#7)', () => {
  let outside: string;

  beforeEach(async () => {
    outside = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-service-outside-'));
    await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
    // Junctions need no symlink privilege on Windows; elsewhere they are plain dir links.
    await fs.symlink(outside, path.join(tmpDir, 'vendor'), 'junction');
    await fs.symlink(path.join(tmpDir, 'src'), path.join(tmpDir, 'pkg-link'), 'junction');
  });

  afterEach(async () => {
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('#7 refuses writes, creates, deletes, renames, copies and uploads through a link that leaves the project', async () => {
    const denied = { code: 'PATH_TRAVERSAL' };
    await expect(fileSystemService.writeFile(tmpDir, 'vendor/secret.txt', 'changed')).rejects.toMatchObject(denied);
    await expect(fileSystemService.createEntry(tmpDir, 'vendor/new.txt', 'file')).rejects.toMatchObject(denied);
    await expect(fileSystemService.deleteEntry(tmpDir, 'vendor/secret.txt')).rejects.toMatchObject(denied);
    await expect(fileSystemService.renameEntry(tmpDir, 'readme.md', 'vendor/readme.md')).rejects.toMatchObject(denied);
    await expect(fileSystemService.renameEntry(tmpDir, 'vendor/secret.txt', 'stolen.txt')).rejects.toMatchObject(denied);
    await expect(fileSystemService.copyEntry(tmpDir, 'readme.md', 'vendor/readme.md')).rejects.toMatchObject(denied);
    await expect(fileSystemService.copyEntry(tmpDir, 'vendor', 'vendor-copy')).rejects.toMatchObject(denied);
    const temp = path.join(tmpDir, 'multer-temp');
    await fs.writeFile(temp, 'payload');
    await expect(
      fileSystemService.uploadFiles(tmpDir, 'vendor', [{ originalname: 'up.txt', path: temp, size: 7 }]),
    ).rejects.toMatchObject(denied);

    expect((await fs.readdir(outside)).sort()).toEqual(['secret.txt']);
    expect(await fs.readFile(path.join(outside, 'secret.txt'), 'utf-8')).toBe('secret');
    expect(await fs.readFile(path.join(tmpDir, 'readme.md'), 'utf-8')).toContain('# Test Project');
  });

  it('#7 refuses project reads through the link; the outside file stays readable by its own path', async () => {
    const denied = { code: 'PATH_TRAVERSAL' };
    await expect(fileSystemService.readFile(tmpDir, 'vendor/secret.txt')).rejects.toMatchObject(denied);
    await expect(fileSystemService.readFileRaw(tmpDir, 'vendor/secret.txt')).rejects.toMatchObject(denied);
    await expect(fileSystemService.readFile(tmpDir, path.join(tmpDir, 'vendor', 'secret.txt'))).rejects.toMatchObject(denied);
    await expect(fileSystemService.listDirectory(tmpDir, 'vendor')).rejects.toMatchObject(denied);
    await expect(fileSystemService.listDirectoryTree(tmpDir, 'vendor')).rejects.toMatchObject(denied);

    const direct = await fileSystemService.readFile(tmpDir, path.join(outside, 'secret.txt'));
    expect(direct.content).toBe('secret');
  });

  it('#7 leaves the outward link out of the list, tree and search, and keeps following links within the project', async () => {
    const listed = (await fileSystemService.listDirectory(tmpDir, '.')).entries.map((e) => e.name);
    expect(listed).not.toContain('vendor');
    expect(listed).toContain('pkg-link');

    const tree = (await fileSystemService.listDirectoryTree(tmpDir, '.')).tree.map((e) => e.name);
    expect(tree).not.toContain('vendor');
    expect(tree).toContain('pkg-link');

    expect((await fileSystemService.searchFiles(tmpDir, 'secret')).results).toEqual([]);

    await fileSystemService.writeFile(tmpDir, 'pkg-link/index.ts', 'export {};');
    expect(await fs.readFile(path.join(tmpDir, 'src', 'index.ts'), 'utf-8')).toBe('export {};');
    expect((await fileSystemService.readFile(tmpDir, 'pkg-link/index.ts')).content).toBe('export {};');
  });

  // A dangling file link: a write through it would create its target outside.
  // A file link needs symlink privilege, which a plain Windows account lacks — skipped there.
  it('#7 refuses a save through a dangling link that points outside the project', async () => {
    try {
      await fs.symlink(path.join(outside, 'planted.md'), path.join(tmpDir, 'notes.md'), 'file');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') return;
      throw err;
    }
    await expect(fileSystemService.writeFile(tmpDir, 'notes.md', 'mine')).rejects.toMatchObject({ code: 'PATH_TRAVERSAL' });
    expect(await fs.readdir(outside)).toEqual(['secret.txt']);
  });
});

// RU-12.1.1 v2 #28 (owner answer 2026-11-06): a UTF-16 text file with a
// byte-order mark opens as text and saves back in the same encoding and mark.
describe('fileSystemService — RU-12.1.1 v2 #28 UTF-16 text with a byte-order mark', () => {
  const le = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  const be = (text: string) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]);
  const original = 'hi 한글\r\n';

  it.each([['le', le], ['be', be]] as const)('#28 UTF-16 %s opens as its text and an unchanged save keeps the bytes', async (name, encode) => {
    const target = path.join(tmpDir, `${name}.txt`);
    await fs.writeFile(target, encode(original));

    const read = await fileSystemService.readFile(tmpDir, `${name}.txt`);
    expect(read).toMatchObject({ isBinary: false, isLarge: false, content: original, version: expect.any(String) });

    await fileSystemService.writeFile(tmpDir, `${name}.txt`, read.content!, { expectedMtime: read.mtime, expectedVersion: read.version });
    expect(await fs.readFile(target)).toEqual(encode(original));
  });

  it.each([['le', le], ['be', be]] as const)('#28 UTF-16 %s: an edited save keeps the encoding, and saves on the written version go through', async (name, encode) => {
    const target = path.join(tmpDir, `${name}.txt`);
    await fs.writeFile(target, encode(original));
    const read = await fileSystemService.readFile(tmpDir, `${name}.txt`);

    const written = await fileSystemService.writeFile(tmpDir, `${name}.txt`, 'edited 편집', { expectedMtime: read.mtime, expectedVersion: read.version });
    expect(await fs.readFile(target)).toEqual(encode('edited 편집'));
    expect(await fileSystemService.readFile(tmpDir, `${name}.txt`)).toMatchObject({ content: 'edited 편집', version: written.version });

    await expect(
      fileSystemService.writeFile(tmpDir, `${name}.txt`, 'again', { expectedMtime: written.mtime, expectedVersion: written.version }),
    ).resolves.toMatchObject({ success: true });
    expect(await fs.readFile(target)).toEqual(encode('again'));
  });

  it('#28 a conflict names the version of the decoded text, and overwriting with it goes through in the same encoding', async () => {
    const target = path.join(tmpDir, 'le.txt');
    await fs.writeFile(target, le(original));
    const read = await fileSystemService.readFile(tmpDir, 'le.txt');
    await fs.writeFile(target, le('theirs'));
    const theirs = await fileSystemService.readFile(tmpDir, 'le.txt');

    const conflict = await fileSystemService
      .writeFile(tmpDir, 'le.txt', 'mine', { expectedMtime: read.mtime, expectedVersion: read.version })
      .catch((error: { code: string; currentMtime: string; currentVersion: string }) => error);
    expect(conflict).toMatchObject({ code: 'STALE_WRITE', currentVersion: theirs.version });

    const { currentMtime, currentVersion } = conflict as { currentMtime: string; currentVersion: string };
    await expect(
      fileSystemService.writeFile(tmpDir, 'le.txt', 'mine', { expectedMtime: currentMtime, expectedVersion: currentVersion }),
    ).resolves.toMatchObject({ success: true });
    expect(await fs.readFile(target)).toEqual(le('mine'));
  });

  it('#28 a hard-linked file and a folder that refuses new files keep the encoding too', async () => {
    const target = path.join(tmpDir, 'le.txt');
    await fs.writeFile(target, le(original));
    await fs.link(target, path.join(tmpDir, 'twin.txt'));
    await fileSystemService.writeFile(tmpDir, 'le.txt', 'linked');
    expect(await fs.readFile(target)).toEqual(le('linked'));
    expect(await fs.readFile(path.join(tmpDir, 'twin.txt'))).toEqual(le('linked'));

    await fs.writeFile(path.join(tmpDir, 'be.txt'), be(original));
    const realWriteFile = fs.writeFile.bind(fs);
    vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
      if (String(file).endsWith('hammoc-save~')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return realWriteFile(file as string, data as string, options as Parameters<typeof fs.writeFile>[2]);
    });
    await fileSystemService.writeFile(tmpDir, 'be.txt', 'in place');
    vi.restoreAllMocks();
    expect(await fs.readFile(path.join(tmpDir, 'be.txt'))).toEqual(be('in place'));
  });

  it('#28 a large UTF-16 file opened in full decodes its whole text', async () => {
    const text = '가'.repeat(LARGE_AT / 2 + 10);
    await fs.writeFile(path.join(tmpDir, 'large.txt'), le(text));
    expect(await fileSystemService.readFile(tmpDir, 'large.txt', { largeAtBytes: LARGE_AT })).toMatchObject({ isBinary: false, isLarge: true, content: null });
    expect(await fileSystemService.readFile(tmpDir, 'large.txt', { largeAtBytes: LARGE_AT, full: true })).toMatchObject({ isLarge: false, content: text });
  });

  it('#28 a broken UTF-16 file or NULs without a mark stay binary', async () => {
    await fs.writeFile(path.join(tmpDir, 'odd.txt'), Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42]));
    await fs.writeFile(path.join(tmpDir, 'nomark.txt'), Buffer.from('hi', 'utf16le'));
    expect(await fileSystemService.readFile(tmpDir, 'odd.txt')).toMatchObject({ isBinary: true, content: null });
    expect(await fileSystemService.readFile(tmpDir, 'nomark.txt')).toMatchObject({ isBinary: true, content: null });
  });
});

// RU-12.1.1 v2 verify10 (#28 UTF-8 BOM branch): UTF-8 with its byte-order mark
// follows the UTF-16 rule — the mark stays out of the text (the editor drew it
// as a dot) and goes back on every save, even one that replaces the whole text.
describe('fileSystemService — RU-12.1.1 v2 #28 UTF-8 text with a byte-order mark', () => {
  const mark = Buffer.from([0xef, 0xbb, 0xbf]);
  const bom = (text: string) => Buffer.concat([mark, Buffer.from(text, 'utf8')]);

  it('#28 opens without the mark, and an unchanged save keeps the bytes', async () => {
    const target = path.join(tmpDir, 'bom.txt');
    await fs.writeFile(target, bom('hi\n'));
    const read = await fileSystemService.readFile(tmpDir, 'bom.txt');
    expect(read).toMatchObject({ isBinary: false, isLarge: false, content: 'hi\n' });

    await fileSystemService.writeFile(tmpDir, 'bom.txt', read.content!, { expectedMtime: read.mtime, expectedVersion: read.version });
    expect(await fs.readFile(target)).toEqual(bom('hi\n'));
  });

  it('#28 a save that replaces the whole text keeps the mark, and the next save on its version goes through', async () => {
    const target = path.join(tmpDir, 'bom.txt');
    await fs.writeFile(target, bom('hi\n'));
    const read = await fileSystemService.readFile(tmpDir, 'bom.txt');

    const written = await fileSystemService.writeFile(tmpDir, 'bom.txt', 'replaced 바꿈', { expectedMtime: read.mtime, expectedVersion: read.version });
    expect(await fs.readFile(target)).toEqual(bom('replaced 바꿈'));
    expect(await fileSystemService.readFile(tmpDir, 'bom.txt')).toMatchObject({ content: 'replaced 바꿈', version: written.version });

    await expect(
      fileSystemService.writeFile(tmpDir, 'bom.txt', 'again', { expectedMtime: written.mtime, expectedVersion: written.version }),
    ).resolves.toMatchObject({ success: true });
    expect(await fs.readFile(target)).toEqual(bom('again'));
  });

  it('#28 a text that still opens with U+FEFF gets no second mark, and its version names what the next read sees', async () => {
    const target = path.join(tmpDir, 'bom.txt');
    await fs.writeFile(target, bom('hi'));
    const written = await fileSystemService.writeFile(tmpDir, 'bom.txt', '﻿old tab');
    expect(await fs.readFile(target)).toEqual(bom('old tab'));
    expect(await fileSystemService.readFile(tmpDir, 'bom.txt')).toMatchObject({ content: 'old tab', version: written.version });
  });

  it('#28 a large UTF-8 file opened in full has its whole text without the mark', async () => {
    const text = 'a'.repeat(LARGE_AT + 10);
    await fs.writeFile(path.join(tmpDir, 'large.txt'), bom(text));
    expect(await fileSystemService.readFile(tmpDir, 'large.txt', { largeAtBytes: LARGE_AT, full: true })).toMatchObject({ isBinary: false, isLarge: false, content: text });
  });

  it('#28 UTF-8 without a mark reads and saves as before', async () => {
    const target = path.join(tmpDir, 'plain.txt');
    await fs.writeFile(target, 'plain\n');
    const read = await fileSystemService.readFile(tmpDir, 'plain.txt');
    expect(read.content).toBe('plain\n');
    await fileSystemService.writeFile(tmpDir, 'plain.txt', 'edited', { expectedVersion: read.version });
    expect(await fs.readFile(target)).toEqual(Buffer.from('edited', 'utf8'));
  });

  // verify11 new-A: a save can change how the file is read next. The version it
  // returns names the next read's text, so the next save from that tab is no
  // false "changed on disk" conflict.
  it.each([['plain.txt', 'plain\n'], ['empty.txt', '']] as const)(
    '#28 verify11 new-A: U+FEFF-led text saved into %s — the written version matches the next read and the next save goes through',
    async (name, original) => {
      const target = path.join(tmpDir, name);
      await fs.writeFile(target, original);
      const read = await fileSystemService.readFile(tmpDir, name);

      const written = await fileSystemService.writeFile(tmpDir, name, '﻿pasted', { expectedMtime: read.mtime, expectedVersion: read.version });
      expect(await fs.readFile(target)).toEqual(bom('pasted'));
      expect(await fileSystemService.readFile(tmpDir, name)).toMatchObject({ content: 'pasted', version: written.version });

      await expect(
        fileSystemService.writeFile(tmpDir, name, '﻿pasted more', { expectedMtime: written.mtime, expectedVersion: written.version }),
      ).resolves.toMatchObject({ success: true });
      expect(await fs.readFile(target)).toEqual(bom('pasted more'));
    },
  );

  it('#28 verify11 new-A: a UTF-16 save that turns the file binary still lets the next save on its version through', async () => {
    const target = path.join(tmpDir, 'le.txt');
    await fs.writeFile(target, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hi', 'utf16le')]));
    const read = await fileSystemService.readFile(tmpDir, 'le.txt');

    const written = await fileSystemService.writeFile(tmpDir, 'le.txt', 'a\u0000b', { expectedMtime: read.mtime, expectedVersion: read.version });
    expect(await fileSystemService.readFile(tmpDir, 'le.txt')).toMatchObject({ isBinary: true });
    await expect(
      fileSystemService.writeFile(tmpDir, 'le.txt', 'ab', { expectedMtime: written.mtime, expectedVersion: written.version }),
    ).resolves.toMatchObject({ success: true });
  });
});
