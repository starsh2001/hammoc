/**
 * Story 28.0.5: Harness workbench service.
 *
 * Domain: the project's `.claude/` subtree and the global `~/.claude/` subtree
 * — the files that drive plugins, skills, MCP servers, hooks, commands, and
 * subagents. Responsibilities are intentionally separated from
 * `fileSystemService` (which serves arbitrary project files) so that path
 * resolution, scope routing, and the structured-edit surface can evolve
 * independently for harness consumers.
 *
 * Method contract surfaces (all throw typed errors from `HARNESS_ERRORS`):
 *   list              — directory contents for a `.claude/` subtree
 *   read              — single file read with binary detection + 1MB truncation
 *   readForEdit       — full-text read for read-modify-write paths (no truncation, binary refused)
 *   write             — raw write with expectedMtime / STALE_WRITE guard
 *   patchStructured   — YAML/JSONC AST-level patch preserving comments & order
 */

import fs from 'fs/promises';
import path from 'path';
import {
  HARNESS_ERRORS,
  type HarnessPathRef,
  type HarnessListResponse,
  type HarnessReadResponse,
  type HarnessWriteRequest,
  type HarnessWriteResponse,
  type HarnessStructuredPatchRequest,
} from '@hammoc/shared';
import { resolveHarnessPath } from '../utils/harnessPaths.js';
import { detectTextEncoding, isBinaryFile, getMimeType, MAX_FILE_SIZE } from '../utils/pathUtils.js';
import { encodeText } from '../utils/textEncoding.js';
import { applyYamlPatch, applyJsoncPatch } from '../utils/structuredEditor.js';
import { fileWatcherService } from './fileWatcherService.js';
import { contentVersion, isStaleWrite, readTextGeneration } from '../utils/contentVersion.js';
import { withFileLock } from '../utils/fileWriteQueue.js';

function throwMapped(code: string, message: string, extras?: Record<string, unknown>): never {
  const err = new Error(message) as NodeJS.ErrnoException & Record<string, unknown>;
  err.code = code;
  if (extras) Object.assign(err, extras);
  throw err;
}

/**
 * Read-modify-write guard (RU-15.1 v2 #3): the caller's `expectedVersion`
 * against the text the service just read and will patch. A mismatch means the
 * content changed since the caller read it — even when the mtime did not — so
 * the patch is refused with what is on disk now. Absent = no version guard.
 */
export function assertReadVersion(
  current: { mtime: string; version: string },
  expectedVersion: string | undefined,
): void {
  if (expectedVersion !== undefined && expectedVersion !== current.version) {
    throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'file changed on disk', {
      currentMtime: current.mtime,
      currentVersion: current.version,
    });
  }
}

/** The per-file write queue (RU-10.1.1 #9) — re-exported for the harness-side writers. */
export { withFileLock };

export interface HarnessWriteOptions {
  /**
   * Create the file only if it does not exist yet (`wx`). A file that
   * appeared since the caller observed it as missing surfaces as STALE_WRITE
   * instead of being overwritten.
   */
  exclusiveCreate?: boolean;
}

class HarnessService {
  /** List entries of a harness subtree. Missing root → empty list (AC1/AC2). */
  async list(ref: HarnessPathRef): Promise<HarnessListResponse> {
    const { resolvedRoot, absolutePath } = await resolveHarnessPath(ref);

    let stat;
    try {
      stat = await fs.stat(absolutePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        // Harness root (or any subdir) that has never been created yet —
        // return an empty list instead of 404 so the UI can render an empty
        // state without a blocking error.
        return {
          scope: ref.scope,
          projectSlug: ref.projectSlug,
          resolvedRoot,
          path: ref.relativePath ?? '',
          entries: [],
        };
      }
      if (code === 'EACCES') {
        throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'permission denied');
      }
      throw error;
    }

    if (!stat.isDirectory()) {
      throwMapped(HARNESS_ERRORS.HARNESS_NOT_A_FILE.code, 'path is not a directory');
    }

    const names = await fs.readdir(absolutePath);
    const entries: HarnessListResponse['entries'] = [];
    for (const name of names) {
      try {
        const entryPath = path.join(absolutePath, name);
        const entryStat = await fs.stat(entryPath);
        entries.push({
          name,
          type: entryStat.isDirectory() ? 'directory' : 'file',
          size: entryStat.isDirectory() ? 0 : entryStat.size,
          modifiedAt: entryStat.mtime.toISOString(),
        });
      } catch {
        // Skip broken symlinks / unstat-able entries — same policy as fileSystemService.
        continue;
      }
    }

    return {
      scope: ref.scope,
      projectSlug: ref.projectSlug,
      resolvedRoot,
      path: ref.relativePath ?? '',
      entries,
    };
  }

  /** Read a single harness file. Binary → content:null, >1MB → truncated. */
  async read(ref: HarnessPathRef): Promise<HarnessReadResponse> {
    const { absolutePath } = await resolveHarnessPath(ref);

    let stat;
    try {
      stat = await fs.stat(absolutePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        throwMapped(HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code, 'file not found');
      }
      if (code === 'EACCES') {
        throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'permission denied');
      }
      throw error;
    }

    if (!stat.isFile()) {
      throwMapped(HARNESS_ERRORS.HARNESS_NOT_A_FILE.code, 'path is not a file');
    }

    const size = stat.size;
    const mtime = stat.mtime.toISOString();
    const mimeType = getMimeType(absolutePath);
    const base = {
      scope: ref.scope,
      projectSlug: ref.projectSlug,
      path: ref.relativePath ?? '',
      size,
      mtime,
      mimeType,
    };

    if (size > 0) {
      const binary = await isBinaryFile(absolutePath);
      if (binary) {
        return { ...base, content: null, isBinary: true, isTruncated: false };
      }
    }

    if (size > MAX_FILE_SIZE) {
      const handle = await fs.open(absolutePath, 'r');
      try {
        const buffer = Buffer.alloc(MAX_FILE_SIZE);
        await handle.read(buffer, 0, MAX_FILE_SIZE, 0);
        return { ...base, content: buffer.toString('utf-8'), isBinary: false, isTruncated: true };
      } finally {
        await handle.close();
      }
    }

    // mtime and text from one handle, so `mtime` + `version` name one generation.
    const { mtime: readMtime, content } = await readTextGeneration(absolutePath);
    return { ...base, mtime: readMtime, content, version: contentVersion(content), isBinary: false, isTruncated: false };
  }

  /**
   * Full-text read for read-modify-write paths (RU-10.1.1 #8). `read` is a
   * display read — it truncates at 1MB and returns `content: null` for binary
   * files — so feeding its result back into a write loses the tail of a large
   * file or the whole of a binary one. This read returns the entire text and
   * refuses binary files outright, so a patch never rewrites what it could not
   * see.
   */
  async readForEdit(ref: HarnessPathRef): Promise<{ content: string; mtime: string; version: string }> {
    const current = await this.read(ref);
    if (current.isBinary || current.content === null) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'cannot edit a binary file');
    }
    if (!current.isTruncated) {
      return { content: current.content, mtime: current.mtime, version: contentVersion(current.content) };
    }
    // Keep the mtime `read` took before any content was read: a save that
    // lands while the full text is re-read then shows up as STALE_WRITE
    // instead of being overwritten by a patch built on the older text (N2).
    const { absolutePath } = await resolveHarnessPath(ref);
    const content = await fs.readFile(absolutePath, 'utf-8');
    return { content, mtime: current.mtime, version: contentVersion(content) };
  }

  /**
   * Write a harness file with optional ETag/mtime conflict check.
   * - expectedMtime present + file exists + mtime differs → STALE_WRITE
   * - expectedVersion present + content differs (same mtime too) → STALE_WRITE (RU-15.1 v2 #3)
   * - expectedMtime present + file missing             → STALE_WRITE (currentMtime: '')
   * - expectedMtime absent                             → force overwrite/create
   * - parent directory missing                         → HARNESS_PARENT_NOT_FOUND (no auto-mkdir)
   * - options.exclusiveCreate + file exists            → STALE_WRITE (currentMtime of the file)
   * The check and the write run under a per-file queue (RU-10.1.1 #9).
   */
  async write(
    ref: HarnessPathRef,
    body: HarnessWriteRequest,
    options: HarnessWriteOptions = {},
  ): Promise<HarnessWriteResponse> {
    const { absolutePath } = await resolveHarnessPath(ref);
    return withFileLock(absolutePath, () => this.writeLocked(absolutePath, body, options));
  }

  private async writeLocked(
    absolutePath: string,
    body: HarnessWriteRequest,
    options: HarnessWriteOptions,
  ): Promise<HarnessWriteResponse> {

    const parentDir = path.dirname(absolutePath);
    try {
      const parentStat = await fs.stat(parentDir);
      if (!parentStat.isDirectory()) {
        throwMapped(HARNESS_ERRORS.HARNESS_PARENT_NOT_FOUND.code, 'parent is not a directory');
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === HARNESS_ERRORS.HARNESS_PARENT_NOT_FOUND.code) throw error;
      if (code === 'ENOENT') {
        throwMapped(HARNESS_ERRORS.HARNESS_PARENT_NOT_FOUND.code, 'parent directory not found');
      }
      if (code === 'EACCES') {
        throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'permission denied on parent');
      }
      throwMapped(HARNESS_ERRORS.HARNESS_WRITE_ERROR.code, 'failed to stat parent directory');
    }

    if (body.expectedMtime !== undefined || body.expectedVersion !== undefined) {
      try {
        // mtime and text of one generation; the version also catches a write
        // that kept the mtime (coarse-mtime volume — RU-15.1 v2 #3).
        const existing = await readTextGeneration(absolutePath);
        if (isStaleWrite(existing, body)) {
          throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'file changed on disk', {
            currentMtime: existing.mtime,
            currentVersion: contentVersion(existing.content),
          });
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          // Caller asserted a specific mtime but the file is gone — treat as stale.
          throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'file missing on disk', { currentMtime: '' });
        }
        if (code === HARNESS_ERRORS.HARNESS_STALE_WRITE.code) throw error;
        if (code === 'EACCES') {
          throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'permission denied');
        }
        // Any other stat failure: fall through and let writeFile surface it.
      }
    }

    // A file that opens with the UTF-8 BOM keeps it: editors are shown its text
    // without the mark (RU-10.1.1 v2 #22), and a text that still carries it
    // gets no second one. A new file is written as sent.
    const encoding = await detectTextEncoding(absolutePath).catch(() => null) === 'utf-8-bom' ? 'utf-8-bom' : 'utf-8';
    const bytes = encodeText(body.content, encoding);
    try {
      await fs.writeFile(absolutePath, bytes, { flag: options.exclusiveCreate ? 'wx' : 'w' });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        const existing = await readTextGeneration(absolutePath).catch(() => null);
        throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'file appeared on disk', existing
          ? { currentMtime: existing.mtime, currentVersion: contentVersion(existing.content) }
          : { currentMtime: '' });
      }
      if (code === 'EACCES') {
        throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'permission denied');
      }
      throwMapped(HARNESS_ERRORS.HARNESS_WRITE_ERROR.code, 'failed to write file');
    }

    const stat = await fs.stat(absolutePath);
    // Share the existing self-write suppression map so the harness watcher
    // (Task 7) swallows our own-write echo on the same path.
    fileWatcherService.noteLocalWrite(absolutePath);

    return { success: true, size: stat.size, mtime: stat.mtime.toISOString(), version: contentVersion(bytes) };
  }

  /**
   * Read-patch-write an AST-level edit. Running the round trip through
   * `write` means an external mutation that sneaks in between our read and
   * write will surface as STALE_WRITE (AC5).
   */
  async patchStructured(
    ref: HarnessPathRef,
    body: HarnessStructuredPatchRequest,
  ): Promise<HarnessWriteResponse> {
    const current = await this.readForEdit(ref);
    assertReadVersion(current, body.expectedVersion);

    const patched = body.format === 'yaml'
      ? applyYamlPatch(current.content, body.ops)
      : applyJsoncPatch(current.content, body.ops);

    const expectedMtime = body.expectedMtime ?? current.mtime;
    // Guarded by the version of the text the patch was built on (RU-15.1 v2 #3).
    return this.write(ref, { content: patched, expectedMtime, expectedVersion: current.version });
  }
}

export const harnessService = new HarnessService();
