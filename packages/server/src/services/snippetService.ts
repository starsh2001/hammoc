/**
 * Story 29.2: Snippet management service.
 *
 * Manages the three-scope snippet store consumed by `snippetResolver` for
 * `%name%` chat-input expansion:
 *
 *   - project   → `<projectRoot>/.hammoc/snippets/<name>.md`         (mutable)
 *   - user      → `~/.hammoc/snippets/<name>.md`                     (mutable)
 *   - bundled   → `<serverDist>/snippets/<name>[.md]`                (read-only)
 *
 * Differences from the harness services (Epic 28):
 *   - no YAML frontmatter — body is free-form markdown
 *   - no plugin scope — `bundled` replaces it but is structurally simpler
 *     (no manifest, no installed_plugins.json lookup)
 *   - no watcher integration (Story 29.2 Phase 1) — `noteLocalWrite` is not
 *     called because snippets are NOT in the harness watcher's subscription
 *     tree (`fileWatcherService` only watches `.claude/`, never `.hammoc/`)
 *
 * STALE_WRITE / HARNESS_FILE_EXISTS contract mirrors `harnessService` so the
 * client can reuse its existing conflict UX.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  HARNESS_ERRORS,
  type SnippetCard,
  type SnippetCopyRequest,
  type SnippetCopyResponse,
  type SnippetDeleteRequest,
  type SnippetDeleteResponse,
  type SnippetListResponse,
  type SnippetReadResponse,
  type SnippetScope,
  type SnippetWriteRequest,
  type SnippetWriteResponse,
} from '@hammoc/shared';
import {
  getBundledSnippetsDir,
  getProjectSnippetsDirOnDisk,
  getUserSnippetsDir,
  resolveSnippetPath,
  validateSnippetName,
  type SnippetPathRef,
} from '../utils/snippetPaths.js';
import { relocationGate } from './projectRelocationGate.js';
import { withFileLock } from './harnessService.js';
import { contentVersion, isStaleWrite, readTextGeneration, type ExpectedVersion } from '../utils/contentVersion.js';

const MAX_FILE_SIZE = 102_400; // 100KB — matches snippetResolver
const PREVIEW_MAX_LEN = 80;

function throwMapped(code: string, message: string, extras?: Record<string, unknown>): never {
  const err = new Error(message) as NodeJS.ErrnoException & Record<string, unknown>;
  err.code = code;
  if (extras) Object.assign(err, extras);
  throw err;
}

/**
 * RU-10.2.2 v2 #6: the write side enforces the same 100KB cap the read side and
 * the resolver enforce — otherwise a snippet can be saved that neither the
 * editor nor `%name` can open again.
 */
function assertSnippetSize(content: string): void {
  if (Buffer.byteLength(content, 'utf-8') > MAX_FILE_SIZE) throwTooLarge();
}

/**
 * RU-10.2.2 v2 verify22 new-A: the size cap is refused under its own code — not
 * the YAML/JSONC parse-failure code (a snippet is free text and is never parsed) —
 * and carries the cap so callers can say why.
 */
function throwTooLarge(): never {
  throwMapped(HARNESS_ERRORS.HARNESS_FILE_TOO_LARGE.code, 'snippet exceeds 100KB limit', {
    limitBytes: MAX_FILE_SIZE,
  });
}

/**
 * Story BS-35 (AC10): a project-scope snippet write into a project being relocated is
 * refused here, in the service, so the REST routes and the MCP snippet tool share it.
 */
function assertNotRelocating(ref: { scope: string; projectSlug?: string }): void {
  if (ref.scope === 'project' && relocationGate.blocksSlug(ref.projectSlug)) {
    throwMapped('PROJECT_RELOCATING', 'the project is being relocated — retry after the move');
  }
}

/**
 * STALE_WRITE unless the snippet file is still the one the caller read — same
 * mtime and, when the caller names it, same content (RU-15.1 v2 #3: the version
 * catches a write that kept the mtime on a coarse-mtime volume). `target` is the
 * file found under the lock (undefined = gone, stale whenever a guard is given).
 */
async function assertSnippetUnchanged(target: string | undefined, expected: ExpectedVersion): Promise<void> {
  if (expected.expectedMtime === undefined && expected.expectedVersion === undefined) return;
  if (target === undefined) {
    throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'snippet missing on disk', { currentMtime: '' });
  }
  let current: { mtime: string; content: string };
  try {
    current = await readTextGeneration(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'snippet missing on disk', { currentMtime: '' });
  }
  if (isStaleWrite(current, expected)) {
    throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'snippet changed on disk', {
      currentMtime: current.mtime,
      currentVersion: contentVersion(current.content),
    });
  }
}

/** Only the guard halves the caller actually sent. */
function expectedOf(body: { expectedMtime?: string; expectedVersion?: string }): ExpectedVersion {
  return {
    ...(body.expectedMtime !== undefined ? { expectedMtime: body.expectedMtime } : {}),
    ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
  };
}

/**
 * Read snippet content from a path, transparently handling both `<name>.md`
 * and the legacy extension-less `<name>` form (snippetResolver back-compat).
 * Returns `null` when neither path exists. The mtime and the content come from
 * one handle, so the version and the mtime name the same file generation.
 */
async function readSnippetFile(
  primaryPath: string,
  legacyPath: string,
): Promise<{ content: string; mtime: string; version: string; size: number; effectivePath: string } | null> {
  for (const candidate of [primaryPath, legacyPath]) {
    try {
      const stat = await fs.stat(candidate);
      if (!stat.isFile()) continue;
      const { mtime, content } = await readTextGeneration(candidate);
      return {
        content,
        mtime,
        version: contentVersion(content),
        size: stat.size,
        effectivePath: candidate,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') continue;
      throw err;
    }
  }
  return null;
}

/** Scan one root for `.md` and extension-less files, returning SnippetCard entries. */
async function scanSnippetDir(dir: string, scope: SnippetScope): Promise<SnippetCard[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const cards: SnippetCard[] = [];
  // Use `for await` style so we don't touch fs serially in a way that blows up
  // on large dirs — but with awaits inside a loop the cost is bounded by the
  // number of files; the user-facing dir is tiny.
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const rawName = entry.name;
    const name = rawName.endsWith('.md') ? rawName.slice(0, -3) : rawName;
    // Skip files whose stem fails NAME_RE — e.g. README.md inside the bundled dir.
    try {
      validateSnippetName(name);
    } catch {
      continue;
    }
    const abs = path.join(dir, rawName);
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    let preview: string | undefined;
    let mtime = stat.mtime.toISOString();
    let version: string | undefined;
    try {
      // One handle for the body and its mtime, so the card's mtime and version
      // name the same generation (RU-15.1 v2 #3).
      const generation = await readTextGeneration(abs);
      mtime = generation.mtime;
      version = contentVersion(generation.content);
      const firstLine = generation.content.split('\n').find((l) => l.trim().length > 0);
      if (firstLine) preview = firstLine.trim().slice(0, PREVIEW_MAX_LEN);
    } catch {
      // unreadable — leave preview and version undefined
    }
    cards.push({
      scope,
      name,
      preview,
      mtime,
      ...(version !== undefined ? { version } : {}),
      size: stat.size,
    });
  }
  return cards;
}

class SnippetService {
  /**
   * List snippets across all three scopes. Names are NOT deduplicated — the
   * client renders one card per (scope, name) combination so users can see
   * shadowing relationships explicitly. Resolution at runtime
   * (snippetResolver) still applies project > user > bundled precedence.
   */
  async list(opts: { projectSlug?: string }): Promise<SnippetListResponse> {
    const tasks: Array<Promise<SnippetCard[]>> = [
      scanSnippetDir(getUserSnippetsDir(), 'user'),
      scanSnippetDir(getBundledSnippetsDir(), 'bundled'),
    ];
    if (opts.projectSlug) {
      tasks.push(
        // RU-10.2.2 v2 #8: a snippets folder linked outside the project lists nothing.
        getProjectSnippetsDirOnDisk(opts.projectSlug).then((dir) => (dir ? scanSnippetDir(dir, 'project') : [])),
      );
    }
    const results = await Promise.all(tasks);
    const merged = results.flat();
    merged.sort((a, b) => a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope));
    return { snippets: merged };
  }

  async read(ref: SnippetPathRef): Promise<SnippetReadResponse> {
    const { absolutePath, legacyAbsolutePath } = await resolveSnippetPath(ref);
    const file = await readSnippetFile(absolutePath, legacyAbsolutePath);
    if (!file) {
      throwMapped(HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code, 'snippet not found', {
        absolutePath,
      });
    }
    if (file.size > MAX_FILE_SIZE) {
      // Refused (not truncated) — the same 100KB cap snippetResolver enforces.
      throwTooLarge();
    }
    return {
      scope: ref.scope,
      name: ref.name,
      content: file.content,
      mtime: file.mtime,
      version: file.version,
      size: file.size,
      absolutePath: file.effectivePath,
    };
  }

  /** Create a new snippet — fails with HARNESS_FILE_EXISTS when a same-named file exists. */
  async create(
    ref: SnippetPathRef,
    body: SnippetWriteRequest,
  ): Promise<SnippetWriteResponse> {
    if (ref.scope === 'bundled') {
      throwMapped(HARNESS_ERRORS.HARNESS_BUNDLED_READONLY.code, 'bundled scope is read-only');
    }
    assertNotRelocating(ref);
    assertSnippetSize(body.content);
    const { absolutePath, legacyAbsolutePath, resolvedRoot } = await resolveSnippetPath(ref);
    // RU-10.2.2 v2 #4: the existence check and the write run as one unit per
    // name (keyed by the canonical path, which every writer of this name uses),
    // and the write itself is exclusive, so two concurrent creates cannot both
    // succeed.
    return withFileLock(absolutePath, async () => {
      // Reject creation if either form already exists.
      for (const candidate of [absolutePath, legacyAbsolutePath]) {
        try {
          const stat = await fs.stat(candidate);
          if (stat.isFile()) {
            throwMapped(HARNESS_ERRORS.HARNESS_FILE_EXISTS.code, 'snippet already exists');
          }
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') continue;
          throw err;
        }
      }
      await fs.mkdir(resolvedRoot, { recursive: true });
      await writeSnippetFile(absolutePath, body.content, { exclusive: true });
      const stat = await fs.stat(absolutePath);
      return { success: true, size: stat.size, mtime: stat.mtime.toISOString(), version: contentVersion(body.content) };
    });
  }

  /** Update an existing snippet body with optional STALE_WRITE guard. */
  async update(
    ref: SnippetPathRef,
    body: SnippetWriteRequest,
  ): Promise<SnippetWriteResponse> {
    if (ref.scope === 'bundled') {
      throwMapped(HARNESS_ERRORS.HARNESS_BUNDLED_READONLY.code, 'bundled scope is read-only');
    }
    assertNotRelocating(ref);
    assertSnippetSize(body.content);
    const { absolutePath, legacyAbsolutePath, resolvedRoot } = await resolveSnippetPath(ref);
    // RU-10.2.2 v2 #3: the stale check and the write it guards run as one unit.
    return withFileLock(absolutePath, () =>
      this.updateLocked(absolutePath, legacyAbsolutePath, resolvedRoot, body),
    );
  }

  private async updateLocked(
    absolutePath: string,
    legacyAbsolutePath: string,
    resolvedRoot: string,
    body: SnippetWriteRequest,
  ): Promise<SnippetWriteResponse> {
    // STALE_WRITE check — try `.md` first, fall back to legacy ext-less form
    // because the existing file may still be in the legacy layout. If neither
    // exists and the caller sent no expectedMtime, treat the write as a fresh
    // create.
    let targetPath = absolutePath;
    let existing;
    try {
      existing = await fs.stat(absolutePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      try {
        existing = await fs.stat(legacyAbsolutePath);
        targetPath = legacyAbsolutePath;
      } catch (err2) {
        if ((err2 as NodeJS.ErrnoException).code !== 'ENOENT') throw err2;
        // Neither exists — caller should use create(); but to keep update()
        // forgiving we proceed and let it be created at the canonical .md path.
        existing = undefined;
        targetPath = absolutePath;
      }
    }

    // RU-10.2.2 v2 #5: an expectedMtime (or expectedVersion) says the caller saw
    // a file — if it is gone now (deleted in another tab or by MCP), the save is
    // stale, not a create. Same contract as the CLAUDE.md / BMad config writers.
    // RU-15.1 v2 #3: the version also refuses a write that kept the mtime.
    await assertSnippetUnchanged(existing ? targetPath : undefined, expectedOf(body));

    if (!existing) {
      await fs.mkdir(resolvedRoot, { recursive: true });
    }
    await writeSnippetFile(targetPath, body.content);
    const stat = await fs.stat(targetPath);
    // The version names what this save wrote, not what a stat after it saw.
    return { success: true, size: stat.size, mtime: stat.mtime.toISOString(), version: contentVersion(body.content) };
  }

  async delete(
    ref: SnippetPathRef,
    body: SnippetDeleteRequest,
  ): Promise<SnippetDeleteResponse> {
    if (ref.scope === 'bundled') {
      throwMapped(HARNESS_ERRORS.HARNESS_BUNDLED_READONLY.code, 'bundled scope is read-only');
    }
    assertNotRelocating(ref);
    const { absolutePath, legacyAbsolutePath } = await resolveSnippetPath(ref);
    return withFileLock(absolutePath, () =>
      this.deleteLocked(absolutePath, legacyAbsolutePath, body),
    );
  }

  private async deleteLocked(
    absolutePath: string,
    legacyAbsolutePath: string,
    body: SnippetDeleteRequest,
  ): Promise<SnippetDeleteResponse> {
    let targetPath: string | null = null;
    let stat;
    for (const candidate of [absolutePath, legacyAbsolutePath]) {
      try {
        stat = await fs.stat(candidate);
        if (stat.isFile()) {
          targetPath = candidate;
          break;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
    }
    if (!targetPath || !stat) {
      throwMapped(HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code, 'snippet not found');
    }

    // RU-15.1 v2 #3: mtime and, when given, content — a same-mtime write is not
    // deleted unseen.
    await assertSnippetUnchanged(targetPath, expectedOf(body));
    await fs.unlink(targetPath);
    return { success: true };
  }

  /**
   * Copy a snippet across scopes.
   *
   *   project ↔ user      → bi-directional
   *   bundled → project   → one-way clone
   *   bundled → user      → one-way clone
   *
   * `bundled` is never a target. When the target exists the call resolves
   * according to `onConflict` (default 'abort' → HARNESS_FILE_EXISTS).
   */
  async copy(req: SnippetCopyRequest): Promise<SnippetCopyResponse> {
    if (req.targetScope !== 'project' && req.targetScope !== 'user') {
      throwMapped(HARNESS_ERRORS.HARNESS_BUNDLED_READONLY.code, 'bundled cannot be a copy target');
    }
    if (req.sourceScope === 'project' && !req.sourceProjectSlug) {
      throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'sourceProjectSlug is required');
    }
    if (req.targetScope === 'project' && !req.targetProjectSlug) {
      throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'targetProjectSlug is required');
    }
    assertNotRelocating({ scope: req.targetScope, projectSlug: req.targetProjectSlug });

    const sourceRef: SnippetPathRef = {
      scope: req.sourceScope,
      projectSlug: req.sourceProjectSlug,
      name: req.sourceName,
    };
    const sourceResolved = await resolveSnippetPath(sourceRef);
    const sourceFile = await readSnippetFile(
      sourceResolved.absolutePath,
      sourceResolved.legacyAbsolutePath,
    );
    if (!sourceFile) {
      throwMapped(HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code, 'source snippet not found');
    }
    assertSnippetSize(sourceFile.content);

    const targetName = req.targetName ?? req.sourceName;
    validateSnippetName(targetName);
    const targetRef: SnippetPathRef = {
      scope: req.targetScope,
      projectSlug: req.targetProjectSlug,
      name: targetName,
    };
    const targetResolved = await resolveSnippetPath(targetRef);
    const content = sourceFile.content;
    return withFileLock(targetResolved.absolutePath, () =>
      this.copyLocked(req, targetName, targetResolved, content),
    );
  }

  private async copyLocked(
    req: SnippetCopyRequest,
    targetName: string,
    targetResolved: { resolvedRoot: string; absolutePath: string; legacyAbsolutePath: string },
    content: string,
  ): Promise<SnippetCopyResponse> {
    // Detect target conflict (either canonical or legacy form).
    let targetExisting = false;
    let targetExistingPath = '';
    for (const candidate of [
      targetResolved.absolutePath,
      targetResolved.legacyAbsolutePath,
    ]) {
      try {
        const stat = await fs.stat(candidate);
        if (stat.isFile()) {
          targetExisting = true;
          targetExistingPath = candidate;
          break;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
    }

    const onConflict = req.onConflict ?? 'abort';
    if (targetExisting) {
      if (onConflict === 'abort') {
        throwMapped(HARNESS_ERRORS.HARNESS_FILE_EXISTS.code, 'target snippet already exists');
      }
      if (onConflict === 'rename') {
        // RU-10.2.2 v2 #1: the conflict above was computed for the new name,
        // so a rename whose new name is also taken is the same 409 — the
        // dialog re-prompts instead of overwriting that other snippet.
        throwMapped(
          HARNESS_ERRORS.HARNESS_FILE_EXISTS.code,
          req.targetName && req.targetName !== req.sourceName
            ? 'target snippet already exists'
            : 'rename requires a distinct targetName',
        );
      }
      // overwrite → fall through.
    }

    // RU-10.2.2 v2 #2: overwrite the file that is there — a legacy
    // extension-less target is rewritten in place (like update()), so the
    // editor, `%name` and the list all keep seeing one file. A fresh target
    // lands at the canonical `<name>.md` and is created exclusively.
    const writePath = targetExisting ? targetExistingPath : targetResolved.absolutePath;
    await fs.mkdir(targetResolved.resolvedRoot, { recursive: true });
    await writeSnippetFile(writePath, content, { exclusive: !targetExisting });

    return {
      success: true,
      target: {
        scope: req.targetScope,
        name: targetName,
        absolutePath: writePath,
      },
    };
  }
}

/**
 * Atomic-ish file write — `fs.writeFile` with utf-8 encoding. `exclusive`
 * creates only (`wx`): a file that appeared meanwhile is HARNESS_FILE_EXISTS.
 */
async function writeSnippetFile(
  absolutePath: string,
  content: string,
  opts: { exclusive?: boolean } = {},
): Promise<void> {
  try {
    await fs.writeFile(absolutePath, content, { encoding: 'utf-8', flag: opts.exclusive ? 'wx' : 'w' });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      throwMapped(HARNESS_ERRORS.HARNESS_FILE_EXISTS.code, 'snippet already exists');
    }
    if (code === 'EACCES') {
      throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'permission denied');
    }
    throwMapped(HARNESS_ERRORS.HARNESS_WRITE_ERROR.code, 'failed to write snippet');
  }
}

export const snippetService = new SnippetService();
