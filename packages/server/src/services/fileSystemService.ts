/**
 * File System Service
 * Provides file reading and directory listing within project boundaries.
 * [Source: Story 11.1 - Task 4]
 */

import fs, { constants as fsConstants } from 'fs/promises';
import { createReadStream } from 'fs';
import type { ReadStream } from 'fs';
import { randomBytes } from 'crypto';
import path from 'path';
import os from 'os';
import {
  isInsideProjectOnDisk,
  realProjectRootOf,
  validateProjectPathOnDisk,
  validateReadPathOnDisk,
} from '../middleware/pathGuard.js';
import { fileWatcherService } from './fileWatcherService.js';
import { detectTextEncoding, getMimeType, isProtectedPath, textEncodingOfBytes } from '../utils/pathUtils.js';
import { decodeText, encodeText, type TextEncoding } from '../utils/textEncoding.js';
import { contentVersion, isStaleWrite, readTextGeneration, type ExpectedVersion } from '../utils/contentVersion.js';
import type {
  FileReadResponse,
  DirectoryListResponse,
  DirectoryTreeEntry,
  DirectoryTreeResponse,
  FileWriteResponse,
  FileCreateResponse,
  FileDeleteResponse,
  FileRenameResponse,
  FileSearchResult,
  FileSearchResponse,
  FileCopyResponse,
  FileUploadResponse,
} from '@hammoc/shared';

/** Names that are paths, not file names, on a Windows server (device names, alternate data streams). */
// eslint-disable-next-line no-control-regex -- control characters are invalid in Windows file names
const WINDOWS_INVALID_NAME_CHARS = /[<>:"|?*\u0000-\u001f]/;
const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(\..*)?$/i;
const WINDOWS_TRAILING_DOT_OR_SPACE = /[. ]$/;

/**
 * Whether a single entry name can name a regular file on this server's filesystem.
 * On Windows `notes:v2.txt` is the `v2.txt` stream of `notes` and `nul.txt` is the
 * null device — a write "succeeds" and the content is nowhere to be seen.
 * A name ending in a dot or space does land on disk (Node writes through `\\?\`),
 * but every ordinary Win32 path strips that ending, so cmd, PowerShell and git
 * cannot find the entry and `git add -A` fails on it.
 */
export function isValidEntryName(name: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!name || name === '.' || name === '..') return false;
  if (platform !== 'win32') return true;
  return !WINDOWS_INVALID_NAME_CHARS.test(name)
    && !WINDOWS_RESERVED_NAMES.test(name)
    && !WINDOWS_TRAILING_DOT_OR_SPACE.test(name);
}

function assertValidEntryName(relativePath: string): void {
  if (!isValidEntryName(path.basename(relativePath))) {
    const err = new Error('Invalid file name');
    (err as NodeJS.ErrnoException).code = 'INVALID_FILE_NAME';
    throw err;
  }
}

/** Lock key for a path — the filesystem compares names case-insensitively on Windows and macOS. */
function pathLockKey(absolutePath: string): string {
  const resolved = path.resolve(absolutePath);
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

/**
 * Replace an existing file's content without a moment where the file on disk is
 * truncated: the new content goes to a sibling temp file first and is renamed over
 * the original, so a failed or interrupted save leaves the original intact.
 * A symlinked file is replaced at its target (the link stays a link). A file with
 * other hard links keeps its inode (in-place write), and so does a file Windows will
 * not let us replace (held open by another process without delete sharing).
 * The replacement must be the same file to everyone else: it takes the original's
 * owner, group and mode, and when the server may not create a sibling in the folder
 * or give the file back to its owner, the save writes in place as it always did.
 * The temp name ends in `~`, which chokidar's atomic mode never reports.
 */
async function replaceFileContent(absolutePath: string, content: Buffer): Promise<void> {
  let target: string;
  let existing;
  try {
    target = await fs.realpath(absolutePath);
    existing = await fs.stat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // A new file (or a link to a missing target) — there is no original to protect.
    await fs.writeFile(absolutePath, content);
    return;
  }
  if (existing.nlink > 1) {
    await fs.writeFile(target, content);
    return;
  }
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${randomBytes(6).toString('hex')}.hammoc-save~`);
  try {
    try {
      await fs.writeFile(temp, content, { flag: 'wx' });
    } catch (error) {
      if (!isPermissionError(error)) throw error;
      // A writable file in a folder that takes no new entries.
      await fs.writeFile(target, content);
      return;
    }
    if (!(await takeOwnership(temp, existing))) {
      await fs.writeFile(target, content);
      return;
    }
    // After chown, which clears set-id bits.
    if (process.platform !== 'win32') await fs.chmod(temp, existing.mode & 0o7777);
    try {
      await fs.rename(temp, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') throw error;
      await fs.writeFile(target, content);
    }
  } finally {
    await fs.rm(temp, { force: true }).catch(() => { /* already renamed into place */ });
  }
}

function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EACCES' || code === 'EPERM';
}

/**
 * Give the temp file the original's owner and group. False when the server may not
 * (another user's file, a group it is not in) — renaming it over would hand the file
 * to the server's user.
 */
async function takeOwnership(temp: string, original: { uid: number; gid: number }): Promise<boolean> {
  const created = await fs.stat(temp);
  if (created.uid === original.uid && created.gid === original.gid) return true;
  try {
    await fs.chown(temp, original.uid, original.gid);
    return true;
  } catch (error) {
    if (isPermissionError(error)) return false;
    throw error;
  }
}

/**
 * FileSystemService - Read files and list directories within project roots
 */
class FileSystemService {
  /** Tail of the mutation queue per path (see {@link withPathLocks}). */
  private pathLocks = new Map<string, Promise<void>>();

  /**
   * Run a check-then-act mutation exclusively for the given paths within this
   * process, so two requests cannot both pass a check (stale mtime, target absent)
   * before either acts. Locks are taken in one synchronous step, so two callers
   * that share several paths queue in a single order and cannot deadlock.
   */
  private async withPathLocks<T>(absolutePaths: string[], fn: () => Promise<T>): Promise<T> {
    const keys = [...new Set(absolutePaths.map(pathLockKey))];
    const prior = keys.map((key) => this.pathLocks.get(key));
    let release!: () => void;
    const done = new Promise<void>((resolve) => { release = resolve; });
    for (const key of keys) this.pathLocks.set(key, done);
    try {
      await Promise.all(prior);
      return await fn();
    } finally {
      release();
      for (const key of keys) {
        if (this.pathLocks.get(key) === done) this.pathLocks.delete(key);
      }
    }
  }

  /**
   * Read a file's content within a project root.
   * Binary files return metadata only (content: null). A text file over
   * `largeAtBytes` also returns metadata only (isLarge) unless `full` is set —
   * the caller decides whether to load it; the text is never cut.
   * @param projectRoot Absolute path to the project root
   * @param relativePath Relative path to the file
   * @param options.largeAtBytes Size above which a text file is large (absent or 0 = never)
   * @param options.full Return the whole text even when the file is large
   * @returns FileReadResponse
   */
  async readFile(
    projectRoot: string,
    relativePath: string,
    options: { largeAtBytes?: number; full?: boolean } = {},
  ): Promise<FileReadResponse> {
    // 1. Validate path (read access allows any local file)
    const absolutePath = await validateReadPathOnDisk(projectRoot, relativePath);

    // 2. Check file exists and get stats
    let stat;
    try {
      stat = await fs.stat(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const err = new Error('File not found');
        (err as NodeJS.ErrnoException).code = 'FILE_NOT_FOUND';
        throw err;
      }
      throw error;
    }

    if (!stat.isFile()) {
      const err = new Error('Path is not a file');
      (err as NodeJS.ErrnoException).code = 'FILE_NOT_FOUND';
      throw err;
    }

    const size = stat.size;
    const mimeType = getMimeType(absolutePath);
    const mtime = stat.mtime.toISOString();

    // 3. Check if binary — a file with a UTF-16 byte-order mark is text in that encoding
    let encoding: TextEncoding = 'utf-8';
    if (size > 0) {
      const detected = await detectTextEncoding(absolutePath);
      if (detected === null) {
        return { content: null, isBinary: true, isLarge: false, size, mimeType, mtime };
      }
      encoding = detected;
    }

    // 4. A large text file: metadata only until the caller asks for the whole text
    if (options.largeAtBytes && size > options.largeAtBytes && !options.full) {
      return { content: null, isBinary: false, isLarge: true, size, mimeType, mtime };
    }

    // 5. Whole read — the whole text, so it carries the content version the next
    // save is checked against (RU-15.1 v2 #3). The mtime and the text come from one
    // handle so the two name the same file generation.
    const generation = await readTextGeneration(absolutePath, encoding);
    // Writes take only the project's own files (writeFile's check); say so up front.
    const writable = await validateProjectPathOnDisk(projectRoot, relativePath).then(() => true, () => false);
    return {
      content: generation.content,
      isBinary: false,
      isLarge: false,
      size,
      mimeType,
      mtime: generation.mtime,
      version: contentVersion(generation.content),
      ...(writable ? {} : { readOnly: true }),
    };
  }

  /**
   * List directory entries within a project root.
   * @param projectRoot Absolute path to the project root
   * @param relativePath Relative path to the directory
   * @returns DirectoryListResponse
   */
  async listDirectory(projectRoot: string, relativePath: string): Promise<DirectoryListResponse> {
    // 1. Validate path stays within project root
    const absolutePath = await validateProjectPathOnDisk(projectRoot, relativePath);

    // 2. Check directory exists
    let stat;
    try {
      stat = await fs.stat(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const err = new Error('Directory not found');
        (err as NodeJS.ErrnoException).code = 'DIRECTORY_NOT_FOUND';
        throw err;
      }
      throw error;
    }

    if (!stat.isDirectory()) {
      const err = new Error('Path is not a directory');
      (err as NodeJS.ErrnoException).code = 'NOT_A_DIRECTORY';
      throw err;
    }

    // 3. Read directory entries
    const dirEntries = await this.readProjectDir(absolutePath, await realProjectRootOf(projectRoot));
    const entries = [];

    for (const name of dirEntries) {
      try {
        const entryPath = path.join(absolutePath, name);
        const entryStat = await fs.stat(entryPath);
        entries.push({
          name,
          type: entryStat.isDirectory() ? 'directory' as const : 'file' as const,
          size: entryStat.isDirectory() ? 0 : entryStat.size,
          modifiedAt: entryStat.mtime.toISOString(),
        });
      } catch {
        // Skip entries that can't be stat'd (e.g., broken symlinks)
        continue;
      }
    }

    return { path: relativePath, entries };
  }

  /**
   * Build a full recursive directory tree.
   * Skips heavy/hidden directories like .git, node_modules, etc.
   * @param projectRoot Absolute path to the project root
   * @param relativePath Relative path to start from
   * @returns DirectoryTreeResponse
   */
  async listDirectoryTree(projectRoot: string, relativePath: string): Promise<DirectoryTreeResponse> {
    const absolutePath = await validateProjectPathOnDisk(projectRoot, relativePath);

    let stat;
    try {
      stat = await fs.stat(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const err = new Error('Directory not found');
        (err as NodeJS.ErrnoException).code = 'DIRECTORY_NOT_FOUND';
        throw err;
      }
      throw error;
    }

    if (!stat.isDirectory()) {
      const err = new Error('Path is not a directory');
      (err as NodeJS.ErrnoException).code = 'NOT_A_DIRECTORY';
      throw err;
    }

    const tree = await this.buildTree(absolutePath, await realProjectRootOf(projectRoot));
    return { path: relativePath, tree };
  }

  /**
   * The names in a project directory, without the links whose real location is
   * outside the project (link policy, RU-12.1.1 v2 #7) — the list, the tree and
   * search do not offer what the explorer refuses to open. Only a link can lead
   * out of a directory that is itself inside the project.
   */
  private async readProjectDir(absolutePath: string, realRoot: string): Promise<string[]> {
    const names: string[] = [];
    for (const entry of await fs.readdir(absolutePath, { withFileTypes: true })) {
      if (entry.isSymbolicLink() && !(await isInsideProjectOnDisk(path.join(absolutePath, entry.name), realRoot))) {
        continue;
      }
      names.push(entry.name);
    }
    return names;
  }

  /** Directories too large to recurse into (listed as entries but with empty children in tree, skipped in search). */
  private static readonly SKIP_DIRS = new Set([
    'node_modules', '.git', '.next', '.cache', '__pycache__', 'dist', '.turbo',
  ]);

  /**
   * Recursively build a tree of DirectoryTreeEntry from the filesystem.
   */
  private async buildTree(absolutePath: string, realRoot: string): Promise<DirectoryTreeEntry[]> {
    const dirEntries = await this.readProjectDir(absolutePath, realRoot);
    const results: DirectoryTreeEntry[] = [];

    for (const name of dirEntries) {
      try {
        const entryPath = path.join(absolutePath, name);
        const entryStat = await fs.stat(entryPath);

        if (entryStat.isDirectory()) {
          const children = FileSystemService.SKIP_DIRS.has(name)
            ? []
            : await this.buildTree(entryPath, realRoot);
          results.push({ name, type: 'directory', children });
        } else {
          results.push({ name, type: 'file' });
        }
      } catch {
        // Skip entries that can't be stat'd (e.g., broken symlinks)
        continue;
      }
    }

    // Sort: directories first, then alphabetical
    results.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });

    return results;
  }

  /**
   * Search files and directories by name within a project root.
   * Recursively searches directories for files matching the query.
   * When includeHidden is false (default), SKIP_DIRS are not recursed into.
   * When includeHidden is true, all directories are searched.
   * Symlink cycles are guarded by a realpath-keyed visited set: a directory
   * is recursed into at most once regardless of how many symlinks point at it.
   * @param projectRoot Absolute path to the project root
   * @param query Search query (case-insensitive name match)
   * @param maxResults Maximum number of results to return
   * @param includeHidden Whether to search inside SKIP_DIRS
   * @param signal Aborted when the caller no longer wants the answer (the client
   *   typed on, or went away) — the walk stops instead of running to the end
   * @returns FileSearchResponse
   */
  async searchFiles(
    projectRoot: string,
    query: string,
    maxResults: number = 100,
    includeHidden: boolean = false,
    signal?: AbortSignal,
  ): Promise<FileSearchResponse> {
    const lowerQuery = query.toLowerCase();
    const results: FileSearchResult[] = [];
    const visited = new Set<string>();
    const realRoot = await realProjectRootOf(projectRoot);
    // Seed visited with the project root's realpath so any symlink that loops
    // back to the root is rejected on first encounter.
    try {
      visited.add(await fs.realpath(projectRoot));
    } catch {
      // If realpath fails, fall through — the regular traversal still runs and
      // the visited set accumulates from here on.
    }
    await this.searchRecursive(projectRoot, '', lowerQuery, results, maxResults, includeHidden, visited, realRoot, signal);
    return { query, results };
  }

  private async searchRecursive(
    absoluteBase: string,
    relativePath: string,
    query: string,
    results: FileSearchResult[],
    maxResults: number,
    includeHidden: boolean,
    visited: Set<string>,
    realRoot: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (results.length >= maxResults || signal?.aborted) return;

    const currentAbsolute = relativePath
      ? path.join(absoluteBase, relativePath)
      : absoluteBase;

    let dirEntries: string[];
    try {
      dirEntries = await this.readProjectDir(currentAbsolute, realRoot);
    } catch {
      return;
    }

    for (const name of dirEntries) {
      if (results.length >= maxResults || signal?.aborted) return;

      try {
        const entryAbsolute = path.join(currentAbsolute, name);
        const entryStat = await fs.stat(entryAbsolute);
        const entryRelative = relativePath ? `${relativePath}/${name}` : name;
        const entryType: 'file' | 'directory' = entryStat.isDirectory() ? 'directory' : 'file';

        if (name.toLowerCase().includes(query)) {
          results.push({ path: entryRelative, name, type: entryType });
        }

        if (entryStat.isDirectory() && (includeHidden || !FileSystemService.SKIP_DIRS.has(name))) {
          // Cycle guard: resolve to canonical inode path and skip if seen.
          // A normal symlink to a fresh directory is still followed once;
          // only second-and-later encounters of the same target are dropped.
          let realEntry: string;
          try {
            realEntry = await fs.realpath(entryAbsolute);
          } catch {
            continue;
          }
          if (visited.has(realEntry)) continue;
          visited.add(realEntry);
          await this.searchRecursive(absoluteBase, entryRelative, query, results, maxResults, includeHidden, visited, realRoot, signal);
        }
      } catch {
        continue;
      }
    }
  }

  /**
   * Write content to a file within a project root.
   * Creates the file if it doesn't exist, overwrites if it does.
   * When the caller names the file generation it last read (`expectedMtime` and/or
   * `expectedVersion`), the file on disk is compared first — a different mtime or,
   * when given, different content throws STALE_WRITE so the caller can surface a
   * conflict UI instead of silently overwriting external changes. The version
   * catches a write that kept the mtime (coarse-mtime volumes — RU-15.1 v2 #3).
   * @param projectRoot Absolute path to the project root
   * @param relativePath Relative path to the file
   * @param content File content to write
   * @param expected What the caller last read (ISO 8601 mtime, content version); omit both to force overwrite
   * @param originSocketId Socket of the browser that saved — the only one spared the change event
   * @returns FileWriteResponse
   */
  async writeFile(
    projectRoot: string,
    relativePath: string,
    content: string,
    expected: ExpectedVersion = {},
    originSocketId?: string,
  ): Promise<FileWriteResponse> {
    const absolutePath = await validateProjectPathOnDisk(projectRoot, relativePath);

    // Check parent directory exists
    const parentDir = path.dirname(absolutePath);
    try {
      const parentStat = await fs.stat(parentDir);
      if (!parentStat.isDirectory()) {
        const err = new Error('Parent path is not a directory');
        (err as NodeJS.ErrnoException).code = 'PARENT_NOT_FOUND';
        throw err;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const err = new Error('Parent directory not found');
        (err as NodeJS.ErrnoException).code = 'PARENT_NOT_FOUND';
        throw err;
      }
      if ((error as NodeJS.ErrnoException).code === 'PARENT_NOT_FOUND') {
        throw error;
      }
      const err = new Error('File system write error');
      (err as NodeJS.ErrnoException).code = 'FS_WRITE_ERROR';
      throw err;
    }

    // A new file takes its name under the same rule as create. A file already on
    // disk stays saveable whatever its name — it has to remain recoverable here.
    await fs.lstat(absolutePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') assertValidEntryName(relativePath);
    });

    // The check and the write run as one step per path — two saves carrying the
    // same generation would otherwise both pass the check and both "succeed".
    return this.withPathLocks([absolutePath], () =>
      this.writeChecked(absolutePath, content, expected, originSocketId));
  }

  private async writeChecked(
    absolutePath: string,
    content: string,
    expected: ExpectedVersion,
    originSocketId: string | undefined,
  ): Promise<FileWriteResponse> {
    // The save writes the file back in the encoding it is stored in, and the
    // check below decodes it the way the read did. A file that cannot be read
    // here (gone, not text) is written as utf-8, as before.
    const encoding = (await detectTextEncoding(absolutePath).catch(() => null)) ?? 'utf-8';

    // Stale-write guard: if the caller named the generation it last read, compare
    // the file on disk before overwriting. An empty mtime names no generation (a
    // file the caller knows is gone). Unguarded writes skip the check.
    const guard: ExpectedVersion = {
      ...(expected.expectedMtime ? { expectedMtime: expected.expectedMtime } : {}),
      ...(expected.expectedVersion !== undefined ? { expectedVersion: expected.expectedVersion } : {}),
    };
    if (guard.expectedMtime !== undefined || guard.expectedVersion !== undefined) {
      try {
        const current = await readTextGeneration(absolutePath, encoding);
        if (isStaleWrite(current, guard)) {
          const err = new Error('File changed on disk since it was last read') as NodeJS.ErrnoException & {
            currentMtime: string;
            currentVersion: string;
          };
          err.code = 'STALE_WRITE';
          err.currentMtime = current.mtime;
          err.currentVersion = contentVersion(current.content);
          throw err;
        }
      } catch (error) {
        // ENOENT just means the file was deleted externally — still treat as stale.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          const err = new Error('File was deleted on disk') as NodeJS.ErrnoException & { currentMtime: string };
          err.code = 'STALE_WRITE';
          err.currentMtime = '';
          throw err;
        }
        if ((error as NodeJS.ErrnoException).code === 'STALE_WRITE') throw error;
        // Any other read failure falls through to the write (best-effort)
      }
    }

    try {
      const bytes = encodeText(content, encoding);
      await replaceFileContent(absolutePath, bytes);
      const stat = await fs.stat(absolutePath);
      // Suppress the watcher echo for this self-write before any chokidar event fires
      fileWatcherService.noteLocalWrite(absolutePath, originSocketId);
      // The version names what this save wrote, not what a stat after it saw: a
      // write landing in between then fails the next save's version check. It is
      // the version of the written bytes as the next read decodes them — the
      // encoding named from those bytes, which a save can change (a text opening
      // with U+FEFF turns plain UTF-8 into UTF-8 with its mark), and a leading
      // U+FEFF that a byte-order mark absorbed is not in that read either.
      const nextEncoding = textEncodingOfBytes(absolutePath, bytes, bytes.length) ?? 'utf-8';
      return { success: true, size: stat.size, mtime: stat.mtime.toISOString(), version: contentVersion(decodeText(bytes, nextEncoding)) };
    } catch {
      const err = new Error('File system write error');
      (err as NodeJS.ErrnoException).code = 'FS_WRITE_ERROR';
      throw err;
    }
  }

  /**
   * Create a new file or directory within a project root.
   * @param projectRoot Absolute path to the project root
   * @param relativePath Relative path for the new entry
   * @param type Entry type ('file' or 'directory')
   * @returns FileCreateResponse
   */
  async createEntry(projectRoot: string, relativePath: string, type: 'file' | 'directory'): Promise<FileCreateResponse> {
    const absolutePath = await validateProjectPathOnDisk(projectRoot, relativePath);
    assertValidEntryName(relativePath);

    // Check if already exists
    try {
      await fs.stat(absolutePath);
      // If stat succeeds, the entry already exists
      const err = new Error('Entry already exists');
      (err as NodeJS.ErrnoException).code = 'FILE_ALREADY_EXISTS';
      throw err;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'FILE_ALREADY_EXISTS') {
        throw error;
      }
      // ENOENT is expected — entry doesn't exist yet
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        const err = new Error('File system write error');
        (err as NodeJS.ErrnoException).code = 'FS_WRITE_ERROR';
        throw err;
      }
    }

    // Check parent directory exists
    const parentDir = path.dirname(absolutePath);
    try {
      const parentStat = await fs.stat(parentDir);
      if (!parentStat.isDirectory()) {
        const err = new Error('Parent path is not a directory');
        (err as NodeJS.ErrnoException).code = 'PARENT_NOT_FOUND';
        throw err;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const err = new Error('Parent directory not found');
        (err as NodeJS.ErrnoException).code = 'PARENT_NOT_FOUND';
        throw err;
      }
      if ((error as NodeJS.ErrnoException).code === 'PARENT_NOT_FOUND') {
        throw error;
      }
      const err = new Error('File system write error');
      (err as NodeJS.ErrnoException).code = 'FS_WRITE_ERROR';
      throw err;
    }

    try {
      // Both create exclusively — an entry that appeared after the check above
      // fails here instead of being truncated to an empty file.
      if (type === 'directory') {
        await fs.mkdir(absolutePath);
      } else {
        await fs.writeFile(absolutePath, '', { encoding: 'utf-8', flag: 'wx' });
      }
      return { success: true, type, path: relativePath };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        const err = new Error('Entry already exists');
        (err as NodeJS.ErrnoException).code = 'FILE_ALREADY_EXISTS';
        throw err;
      }
      const err = new Error('File system write error');
      (err as NodeJS.ErrnoException).code = 'FS_WRITE_ERROR';
      throw err;
    }
  }

  /**
   * Delete a file or directory within a project root.
   * Protected directories require force=true.
   * @param projectRoot Absolute path to the project root
   * @param relativePath Relative path to delete
   * @param force Allow deletion of protected directories
   * @returns FileDeleteResponse
   */
  async deleteEntry(projectRoot: string, relativePath: string, force: boolean = false): Promise<FileDeleteResponse> {
    const absolutePath = await validateProjectPathOnDisk(projectRoot, relativePath);

    // Check existence
    let stat;
    try {
      stat = await fs.stat(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const err = new Error('File not found');
        (err as NodeJS.ErrnoException).code = 'FILE_NOT_FOUND';
        throw err;
      }
      const err = new Error('File system write error');
      (err as NodeJS.ErrnoException).code = 'FS_WRITE_ERROR';
      throw err;
    }

    // The project root itself is never deletable, force or not — the path guard
    // admits the root (it is inside itself) and no protected-name rule covers it.
    if (path.resolve(absolutePath) === path.resolve(projectRoot)) {
      const err = new Error('The project root cannot be deleted');
      (err as NodeJS.ErrnoException).code = 'PROTECTED_PATH';
      throw err;
    }

    // Protected path check
    if (isProtectedPath(relativePath) && !force) {
      const err = new Error('Protected path requires force flag');
      (err as NodeJS.ErrnoException).code = 'PROTECTED_PATH';
      throw err;
    }

    try {
      if (stat.isDirectory()) {
        await fs.rm(absolutePath, { recursive: true });
      } else {
        await fs.unlink(absolutePath);
      }
      return { success: true, path: relativePath };
    } catch {
      const err = new Error('File system write error');
      (err as NodeJS.ErrnoException).code = 'FS_WRITE_ERROR';
      throw err;
    }
  }

  /**
   * Rename a file or directory within a project root.
   * Both source and target paths are validated against traversal.
   * @param projectRoot Absolute path to the project root
   * @param relativePath Source relative path
   * @param newRelativePath Target relative path
   * @returns FileRenameResponse
   */
  async renameEntry(projectRoot: string, relativePath: string, newRelativePath: string): Promise<FileRenameResponse> {
    const sourceAbsolute = await validateProjectPathOnDisk(projectRoot, relativePath);
    const targetAbsolute = await validateProjectPathOnDisk(projectRoot, newRelativePath);
    assertValidEntryName(newRelativePath);

    // The target-absent check and the rename run as one step per path — two
    // renames onto the same name would otherwise both pass and the first moved
    // entry would be overwritten by the second.
    return this.withPathLocks([sourceAbsolute, targetAbsolute], () =>
      this.renameChecked(sourceAbsolute, targetAbsolute, relativePath, newRelativePath));
  }

  private async renameChecked(
    sourceAbsolute: string,
    targetAbsolute: string,
    relativePath: string,
    newRelativePath: string,
  ): Promise<FileRenameResponse> {
    // Check source exists
    let sourceStat;
    try {
      sourceStat = await fs.stat(sourceAbsolute, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const err = new Error('Source not found');
        (err as NodeJS.ErrnoException).code = 'FILE_NOT_FOUND';
        throw err;
      }
      const err = new Error('File system write error');
      (err as NodeJS.ErrnoException).code = 'FS_WRITE_ERROR';
      throw err;
    }

    // Check target doesn't exist
    try {
      const targetStat = await fs.stat(targetAbsolute, { bigint: true });
      // On a case-insensitive filesystem `readme.md` → `README.md` finds the source
      // itself under the new spelling: that is a rename of the name's case, not a clash.
      const caseOnlyRename = sourceAbsolute !== targetAbsolute
        && sourceAbsolute.toLowerCase() === targetAbsolute.toLowerCase()
        && targetStat.dev === sourceStat.dev
        && targetStat.ino === sourceStat.ino;
      if (caseOnlyRename) return this.renameNow(sourceAbsolute, targetAbsolute, relativePath, newRelativePath);
      // If stat succeeds, target exists
      const err = new Error('Target already exists');
      (err as NodeJS.ErrnoException).code = 'RENAME_TARGET_EXISTS';
      throw err;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'RENAME_TARGET_EXISTS') {
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        const err = new Error('File system write error');
        (err as NodeJS.ErrnoException).code = 'FS_WRITE_ERROR';
        throw err;
      }
    }

    // Check target parent directory exists
    const targetParentDir = path.dirname(targetAbsolute);
    try {
      const parentStat = await fs.stat(targetParentDir);
      if (!parentStat.isDirectory()) {
        const err = new Error('Target parent path is not a directory');
        (err as NodeJS.ErrnoException).code = 'PARENT_NOT_FOUND';
        throw err;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const err = new Error('Target parent directory not found');
        (err as NodeJS.ErrnoException).code = 'PARENT_NOT_FOUND';
        throw err;
      }
      if ((error as NodeJS.ErrnoException).code === 'PARENT_NOT_FOUND') {
        throw error;
      }
      const err = new Error('File system write error');
      (err as NodeJS.ErrnoException).code = 'FS_WRITE_ERROR';
      throw err;
    }

    return this.renameNow(sourceAbsolute, targetAbsolute, relativePath, newRelativePath);
  }

  private async renameNow(
    sourceAbsolute: string,
    targetAbsolute: string,
    relativePath: string,
    newRelativePath: string,
  ): Promise<FileRenameResponse> {
    try {
      await fs.rename(sourceAbsolute, targetAbsolute);
      return { success: true, oldPath: relativePath, newPath: newRelativePath };
    } catch {
      const err = new Error('File system write error');
      (err as NodeJS.ErrnoException).code = 'FS_WRITE_ERROR';
      throw err;
    }
  }

  /**
   * Copy a file or directory within a project root.
   * @param projectRoot Absolute path to the project root
   * @param sourcePath Source relative path
   * @param destinationPath Destination relative path
   * @returns FileCopyResponse
   */
  async copyEntry(projectRoot: string, sourcePath: string, destinationPath: string): Promise<FileCopyResponse> {
    const sourceAbsolute = await validateProjectPathOnDisk(projectRoot, sourcePath);
    const destAbsolute = await validateProjectPathOnDisk(projectRoot, destinationPath);
    assertValidEntryName(destinationPath);

    // Check source exists
    let sourceStat;
    try {
      sourceStat = await fs.stat(sourceAbsolute);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const err = new Error('Source not found');
        (err as NodeJS.ErrnoException).code = 'FILE_NOT_FOUND';
        throw err;
      }
      const err = new Error('File system write error');
      (err as NodeJS.ErrnoException).code = 'FS_WRITE_ERROR';
      throw err;
    }

    // Directory-specific checks
    if (sourceStat.isDirectory()) {
      // Prevent copying a directory into itself or its subdirectory (infinite recursion)
      const normalizedSrc = sourceAbsolute.replace(/\\/g, '/').replace(/\/$/, '');
      const normalizedDest = destAbsolute.replace(/\\/g, '/').replace(/\/$/, '');
      if (normalizedDest.startsWith(normalizedSrc + '/')) {
        const err = new Error('Cannot copy a directory into itself');
        (err as NodeJS.ErrnoException).code = 'FS_WRITE_ERROR';
        throw err;
      }

      // Limit directory copy size to prevent HTTP timeout on large trees
      const MAX_COPY_ENTRIES = 1000;
      let count = 0;
      const countEntries = async (dir: string): Promise<void> => {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          count++;
          if (count > MAX_COPY_ENTRIES) {
            const err = new Error('Directory too large to copy (max 1000 entries)');
            (err as NodeJS.ErrnoException).code = 'COPY_TOO_LARGE';
            throw err;
          }
          if (entry.isDirectory()) {
            await countEntries(path.join(dir, entry.name));
          }
        }
      };
      await countEntries(sourceAbsolute);
    }

    // Check destination parent directory exists
    const destParentDir = path.dirname(destAbsolute);
    try {
      const parentStat = await fs.stat(destParentDir);
      if (!parentStat.isDirectory()) {
        const err = new Error('Destination parent path is not a directory');
        (err as NodeJS.ErrnoException).code = 'PARENT_NOT_FOUND';
        throw err;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const err = new Error('Destination parent directory not found');
        (err as NodeJS.ErrnoException).code = 'PARENT_NOT_FOUND';
        throw err;
      }
      if ((error as NodeJS.ErrnoException).code === 'PARENT_NOT_FOUND') {
        throw error;
      }
      const err = new Error('File system write error');
      (err as NodeJS.ErrnoException).code = 'FS_WRITE_ERROR';
      throw err;
    }

    // Use force: false to atomically prevent overwriting (no TOCTOU race)
    // Skip symlinks that point outside the project root to prevent data exfiltration
    // (the link policy — a dangling link is judged by where it points; it is copied
    // as a link if it stays inside).
    const realRoot = await realProjectRootOf(projectRoot);
    const symlinkFilter = async (src: string): Promise<boolean> => {
      const srcStat = await fs.lstat(src);
      if (!srcStat.isSymbolicLink()) return true;
      return isInsideProjectOnDisk(src, realRoot);
    };

    try {
      await fs.cp(sourceAbsolute, destAbsolute, { recursive: true, force: false, errorOnExist: true, filter: symlinkFilter });
      return { success: true, sourcePath, destinationPath };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_FS_CP_EEXIST') {
        const err = new Error('Destination already exists');
        (err as NodeJS.ErrnoException).code = 'COPY_TARGET_EXISTS';
        throw err;
      }
      const err = new Error('File system write error');
      (err as NodeJS.ErrnoException).code = 'FS_WRITE_ERROR';
      throw err;
    }
  }

  /**
   * Save uploaded files to a directory within a project root.
   * @param projectRoot Absolute path to the project root
   * @param targetDir Target directory relative path
   * @param files Array of multer-uploaded files
   * @returns FileUploadResponse
   */
  async uploadFiles(
    projectRoot: string,
    targetDir: string,
    files: Array<{ originalname: string; path: string; size: number }>,
  ): Promise<FileUploadResponse> {
    // Collect temp paths upfront so finally always cleans up, even on early validation throws
    const tempPaths = files.map(f => f.path);

    try {
      const targetAbsolute = await validateProjectPathOnDisk(projectRoot, targetDir);

      // Check target directory exists
      try {
        const stat = await fs.stat(targetAbsolute);
        if (!stat.isDirectory()) {
          const err = new Error('Target is not a directory');
          (err as NodeJS.ErrnoException).code = 'NOT_A_DIRECTORY';
          throw err;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          const err = new Error('Directory not found');
          (err as NodeJS.ErrnoException).code = 'DIRECTORY_NOT_FOUND';
          throw err;
        }
        if ((error as NodeJS.ErrnoException).code === 'NOT_A_DIRECTORY' ||
            (error as NodeJS.ErrnoException).code === 'DIRECTORY_NOT_FOUND') {
          throw error;
        }
        const err = new Error('File system write error');
        (err as NodeJS.ErrnoException).code = 'FS_WRITE_ERROR';
        throw err;
      }

      // Pass 1: Validate all files before writing any
      const filesToMove: Array<{ relativePath: string; destPath: string; tempPath: string; size: number }> = [];
      const destPathSet = new Set<string>();

      for (const file of files) {
        // Sanitize filename: strip directory components to prevent path traversal
        const safeName = path.basename(file.originalname);
        const relativePath = targetDir === '.' ? safeName : `${targetDir}/${safeName}`;
        // A name another OS allows can be a stream or a device here — refuse it
        // rather than "upload" into somewhere the file never shows up.
        assertValidEntryName(relativePath);
        // Validate each file path stays within project root and use the validated absolute path
        const destPath = await validateProjectPathOnDisk(projectRoot, relativePath);

        // Reject duplicate destinations within the same batch
        if (destPathSet.has(destPath)) {
          const err = new Error('File already exists');
          (err as NodeJS.ErrnoException).code = 'FILE_ALREADY_EXISTS';
          throw err;
        }
        destPathSet.add(destPath);

        filesToMove.push({ relativePath, destPath, tempPath: file.path, size: file.size });
      }

      // Pass 2: Copy temp files to destination atomically (COPYFILE_EXCL prevents overwrite)
      const uploadedFiles: Array<{ path: string; size: number }> = [];
      const copiedPaths: string[] = [];

      try {
        for (const file of filesToMove) {
          // COPYFILE_EXCL fails if dest exists (atomic create-or-fail, no TOCTOU race)
          // copyFile works across filesystems unlike rename (avoids EXDEV)
          // Note: concurrent readers may see partial content during write; full atomicity
          // would require write-to-temp + link(), but cross-platform cost outweighs the risk.
          await fs.copyFile(file.tempPath, file.destPath, fsConstants.COPYFILE_EXCL);
          copiedPaths.push(file.destPath);
          uploadedFiles.push({ path: file.relativePath, size: file.size });
        }
      } catch (error) {
        // Rollback: remove files that were already copied
        for (const copiedPath of copiedPaths) {
          try { await fs.unlink(copiedPath); } catch { /* best-effort */ }
        }
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          const err = new Error('File already exists');
          (err as NodeJS.ErrnoException).code = 'FILE_ALREADY_EXISTS';
          throw err;
        }
        const err = new Error('File upload error');
        (err as NodeJS.ErrnoException).code = 'UPLOAD_ERROR';
        throw err;
      }

      return { success: true, files: uploadedFiles };
    } finally {
      // Always clean up multer temp files
      for (const tempPath of tempPaths) {
        try { await fs.unlink(tempPath); } catch { /* already moved or doesn't exist */ }
      }
    }
  }

  /**
   * Where a link's path points and what is there (Story BS-48): a project-relative,
   * absolute or home (`~`, `~/x`) path resolved as a read would resolve it — any local
   * path, network shares refused — and whether it is a file, a folder or nothing.
   * The client maps the absolute path to the project that holds it.
   */
  async locatePath(projectRoot: string, requestedPath: string): Promise<{ kind: 'file' | 'directory' | 'missing'; path: string }> {
    const home = /^~(?=$|[/\\])/.test(requestedPath) ? os.homedir() + requestedPath.slice(1) : requestedPath;
    const absolutePath = await validateReadPathOnDisk(projectRoot, home);
    let stat;
    try {
      stat = await fs.stat(absolutePath);
    } catch {
      return { kind: 'missing', path: absolutePath };
    }
    // A link typed in another case (`D:\Repo\SRC` for `D:\repo\src`) names the same entry
    // on a case-insensitive disk: answer with the disk's own spelling, so the explorer
    // finds the folder's row. Only case is taken, segment by segment from the end — the
    // tail the asked path and the disk's path share. Where they part (a short 8.3 name, a
    // link or junction, macOS `/var` → `/private/var`) the spelling asked is kept, which
    // the projects' own paths are written in.
    const onDisk = await fs.realpath(absolutePath).catch(() => absolutePath);
    const asked = absolutePath.split(path.sep);
    const disk = onDisk.split(path.sep);
    for (let a = asked.length - 1, d = disk.length - 1; a >= 0 && d >= 0; a--, d--) {
      if (asked[a].toLowerCase() !== disk[d].toLowerCase()) break;
      asked[a] = disk[d];
    }
    const spelled = asked.join(path.sep);
    return { kind: stat.isDirectory() ? 'directory' : 'file', path: spelled };
  }

  /**
   * Resolve a file for raw binary serving: its size, MIME type and an opener for
   * a stream over the whole file or one byte range (inclusive, for HTTP Range).
   * @param projectRoot Absolute path to the project root
   * @param relativePath Relative path to the file
   */
  async readFileRaw(
    projectRoot: string,
    relativePath: string,
  ): Promise<{ size: number; mimeType: string; open: (range?: { start: number; end: number }) => ReadStream }> {
    const absolutePath = await validateReadPathOnDisk(projectRoot, relativePath);

    let stat;
    try {
      stat = await fs.stat(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const err = new Error('File not found');
        (err as NodeJS.ErrnoException).code = 'FILE_NOT_FOUND';
        throw err;
      }
      throw error;
    }

    if (!stat.isFile()) {
      const err = new Error('Path is not a file');
      (err as NodeJS.ErrnoException).code = 'FILE_NOT_FOUND';
      throw err;
    }

    const mimeType = getMimeType(absolutePath);
    const open = (range?: { start: number; end: number }) =>
      createReadStream(absolutePath, range ? { start: range.start, end: range.end } : undefined);
    return { size: stat.size, mimeType, open };
  }
}

export const fileSystemService = new FileSystemService();
