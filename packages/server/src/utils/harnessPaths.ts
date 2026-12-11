/**
 * Story 28.0.5: Harness workbench path resolver.
 *
 * Resolves `~/.claude` (user scope) and `<projectRoot>/.claude` (project scope)
 * into absolute paths and enforces that any relative path requested by the
 * caller stays inside the resolved root. Every entry point into `harnessService`
 * MUST route through `resolveHarnessPath` so that Windows/POSIX separator
 * mixing, drive letters, UNC paths, and null-byte inputs cannot escape the
 * subtree.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { comparablePath, isWithin, realTargetOf as realTargetOnDisk } from './pathContainment.js';
import { projectService } from '../services/projectService.js';
import {
  SLUG_RECORD_OWNER_FILE,
  forgetSettledSlugRecords,
  judgeSlugRecord,
  serializeSlugRecord,
  settleSlugRecord,
  slugRecordHold,
  slugRecordOwnedBy,
  type SlugRecordHold,
} from './slugRecordAside.js';
import { parseJsoncDocument } from './structuredEditor.js';
import { claudeConfigDir, claudeGlobalConfigPath } from './claudeConfigDir.js';
import { getMethodologyBundleDir } from '../services/methodologyRegistry.js';
import { HARNESS_ERRORS, type HarnessLocalBackupNotOwned, type HarnessPathRef, type Methodology } from '@hammoc/shared';

/**
 * Test-only dependency-injection hook. When set, `getUserHarnessRoot()` returns
 * this value instead of `~/.claude`. Production configurations leave it unset
 * (no effect); unit tests in `harnessPaths.test.ts` / `harnessService.test.ts`
 * redirect the user scope to a temp directory so they never touch the real
 * home directory.
 */
const HOME_OVERRIDE_ENV = 'HAMMOC_HARNESS_HOME_OVERRIDE';

/** Return the absolute path to the user-scope harness root — the engine's config folder
 *  (CLAUDE_CONFIG_DIR, else `~/.claude`; RU-09.1.2 v2 #55). */
export function getUserHarnessRoot(): string {
  const override = process.env[HOME_OVERRIDE_ENV];
  if (override && override.length > 0) {
    return override;
  }
  return claudeConfigDir();
}

/**
 * Test-only redirect of the engine's own config file (see {@link getEngineConfigPath}),
 * alongside {@link HOME_OVERRIDE_ENV} — the two live in different folders.
 */
const ENGINE_CONFIG_OVERRIDE_ENV = 'HAMMOC_ENGINE_CONFIG_OVERRIDE';

/**
 * The engine's own config file, `~/.claude.json` (inside CLAUDE_CONFIG_DIR when set — RU-09.1.2
 * v2 #55) — where Claude Code keeps the user-scope
 * MCP servers (`mcpServers`) and each project's local-scope ones
 * (`projects[<key>].mcpServers`), RU-10.1.2 #3·#7 (measured with the bundled CLI).
 */
export function getEngineConfigPath(): string {
  const override = process.env[ENGINE_CONFIG_OVERRIDE_ENV];
  if (override && override.length > 0) return override;
  return claudeGlobalConfigPath();
}

/**
 * The key of a project's entry under `projects` of `~/.claude.json`: the working directory
 * the engine runs in, with `/` separators on Windows (measured: the CLI reads and writes
 * `C:/x/proj`, and a `C:\x\proj` key is not read).
 */
export function engineProjectKey(projectRoot: string): string {
  const resolved = path.resolve(projectRoot);
  return process.platform === 'win32' ? resolved.split('\\').join('/') : resolved;
}

/** The folder of the local-only backups — the first segment of their user-scope relative path. */
const LOCAL_BACKUP_DIR = 'local-disabled';

/**
 * The root of the local-only backups, `<home>/.claude/local-disabled`. It is Hammoc's own
 * keep-place, which the engine never reads, so it does not follow CLAUDE_CONFIG_DIR the way the
 * user harness root does (RU-09.1.2 v2 verify34 new-A): the bundled agent-repo-move renames the
 * slug folders there and rewrites the paths inside on a move, and 1.x kept them there. Under the
 * test home override it sits in that root, as before.
 */
export function getLocalBackupRoot(): string {
  const override = process.env[HOME_OVERRIDE_ENV];
  return path.join(override && override.length > 0 ? override : path.join(os.homedir(), '.claude'), LOCAL_BACKUP_DIR);
}

/** Whether a user-scope relative path names something in the local-only backups ({@link getLocalBackupRoot}). */
function isLocalBackupPath(relativePath: string): boolean {
  return path.normalize(relativePath).split(/[\\/]/)[0] === LOCAL_BACKUP_DIR;
}

/**
 * The user-scope relative path of a project's local-only backup file (RU-10.1.2 #9): a
 * turned-off local hook or MCP server is kept in `~/.claude/local-disabled/<slug>/<file>`,
 * never in the project folder, so a secret it carries cannot end up in a shared file.
 */
export function localBackupRelativePath(projectSlug: string, fileName: 'hooks.disabled.json' | 'mcp.disabled.json'): string {
  if (!/^[A-Za-z0-9._-]+$/.test(projectSlug) || projectSlug === '.' || projectSlug === '..') {
    const err = new Error('invalid project slug for a local backup') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
  return `${LOCAL_BACKUP_DIR}/${projectSlug}/${fileName}`;
}

/** The absolute path of a project's local-only backup file (`~/.claude/local-disabled/<slug>/<file>`). */
export function localBackupFilePath(projectSlug: string, fileName: 'hooks.disabled.json' | 'mcp.disabled.json'): string {
  return path.join(path.dirname(getLocalBackupRoot()), ...localBackupRelativePath(projectSlug, fileName).split('/'));
}

/** The absolute folder holding a project's local-only backups (`~/.claude/local-disabled/<slug>`). */
export function localBackupDir(projectSlug: string): string {
  return path.dirname(localBackupFilePath(projectSlug, 'hooks.disabled.json'));
}

const LOCAL_BACKUP_FILES = ['hooks.disabled.json', 'mcp.disabled.json'] as const;

/**
 * Whether a local-only backup file holds no item, read the way the harness reads it (JSONC, blank =
 * no document): a hooks backup whose `hooks` events are all empty lists, an MCP backup without a
 * server. Anything else — a file that is not JSONC, another key, a matcher group — holds something.
 */
function holdsNoItem(fileName: (typeof LOCAL_BACKUP_FILES)[number], text: string): boolean {
  const doc = parseJsoncDocument(text);
  if (!doc.ok) return false;
  if (doc.value === undefined || doc.value === null) return true;
  if (typeof doc.value !== 'object' || Array.isArray(doc.value)) return false;
  const key = fileName === 'hooks.disabled.json' ? 'hooks' : 'mcpServers';
  const top = doc.value as Record<string, unknown>;
  if (Object.keys(top).some((k) => k !== key)) return false;
  const inner = top[key];
  if (inner === undefined || inner === null) return true;
  if (typeof inner !== 'object' || Array.isArray(inner)) return false;
  const values = Object.values(inner as Record<string, unknown>);
  return fileName === 'hooks.disabled.json' ? values.every((v) => Array.isArray(v) && v.length === 0) : values.length === 0;
}

/** Whether the local-only backup folder `dir` holds only its owner record and backups with no item. */
async function localBackupFolderEmpty(dir: string): Promise<boolean> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return false;
  }
  for (const name of names) {
    if (name === SLUG_RECORD_OWNER_FILE) continue;
    const file = LOCAL_BACKUP_FILES.find((f) => f === name);
    if (!file) return false;
    let text: string;
    try {
      text = await fs.readFile(path.join(dir, name), 'utf-8');
    } catch {
      return false;
    }
    if (!holdsNoItem(file, text)) return false;
  }
  return true;
}

/**
 * Remove `projectPath`'s local-only backup folder `dir` when it holds no item — the last turned-off
 * local hook or MCP server deleted leaves its empty backups and the owner record behind. Such a
 * folder carries nothing, yet a relocation (Hammoc's plan and the bundled tool alike) counts a folder
 * that is there as one to carry, and refuses the move when an earlier project's folder at the new
 * slug cannot be set aside (RU-09.1.1 v2 #82). Only the project's own folder no unfinished move
 * holds goes; one with a file the harness cannot read stays.
 */
export async function removeEmptyLocalBackup(dir: string, projectPath: string): Promise<void> {
  await serializeSlugRecord(dir, async () => {
    const { holder, hold } = await judgeSlugRecord(dir, projectPath);
    if (hold || holder !== 'mine' || !(await localBackupFolderEmpty(dir))) return;
    // Out of the slug's way first, then judged again: a turned-off item written meanwhile is kept.
    const away = path.join(path.dirname(dir), `.${path.basename(dir)}.empty-${process.pid}-${Date.now()}`);
    await fs.rename(dir, away);
    forgetSettledSlugRecords();
    if (await localBackupFolderEmpty(away)) {
      await fs.rm(away, { recursive: true, force: true });
      return;
    }
    await fs.rename(away, dir).catch((err) => {
      throw new Error(`a turned-off local item was written to ${dir} while it was being removed — kept at ${away}: ${err instanceof Error ? err.message : String(err)}`);
    });
  });
}

/**
 * Whether `ref` is a project's local-only backup (`local-disabled/<slug>/<file>` in the user
 * scope) that an unfinished move keeps from the project: the slug folder is held and the
 * project's path is not the side the move's journal gives it to — the other side (a copy left
 * at the origin, a project registered there since) or one the journal cannot place. The items
 * in it are the moving project's: such a project reads none and writes none until the move is
 * undone, as its guarded baseline reads none and its methodology archive refuses a transition
 * (RU-09.1.1 v2 #34 · verify30). Any other ref is not a project's backup: false.
 */
export async function localBackupWithheld(ref: HarnessPathRef): Promise<boolean> {
  const access = await localBackupAccess(ref);
  return access !== null && ((access.hold !== null && access.hold.at === null) || access.notOwned !== null);
}

/**
 * Whether this project may use its local-only backup `ref`: the unfinished move holding it, or —
 * none holding it — whether the folder at the slug is not known to be the project's (`notOwned`:
 * its owner record cannot be read, or names another path). Such a folder is neither read nor
 * written, as the guarded baseline reads none and the methodology archive refuses a transition —
 * one rule for the three slug-named records (RU-10.1.2 v2 verify16 new-A · RU-09.1.1 v2 #33). The
 * owner record alone is judged: the project root's resolve settled the folder before
 * (`resolveProjectRoot`), so a move-proven owner is this path's by now. Null for any other ref.
 */
async function localBackupAccess(ref: HarnessPathRef): Promise<{ hold: SlugRecordHold | null; notOwned: LocalBackupNotOwned | null } | null> {
  const slug = ref.scope === 'user' ? /^local-disabled\/([^/]+)\/[^/]+$/.exec(ref.relativePath ?? '')?.[1] : undefined;
  if (!slug) return null;
  let root: string;
  try {
    root = await projectService.resolveOriginalPath(slug);
  } catch {
    return null; // no project: the harness refuses it on its own
  }
  const dir = localBackupDir(slug);
  const hold = await slugRecordHold(dir, root);
  if (hold) return { hold, notOwned: null };
  return { hold: null, notOwned: await notOwnedAt(dir, root) };
}

/** A project's local-only backup folder that is not known to be its own (see {@link localBackupNotOwned}). */
export type LocalBackupNotOwned = HarnessLocalBackupNotOwned;

async function notOwnedAt(dir: string, root: string): Promise<LocalBackupNotOwned | null> {
  const holder = await slugRecordOwnedBy(dir, root);
  return holder === 'unknown' || holder === 'other' ? { ownerFile: path.join(dir, SLUG_RECORD_OWNER_FILE), holder } : null;
}

/**
 * The project's local-only backup folder when no unfinished move holds it and it is not known to
 * be the project's — its turned-off local items are not listed and nothing is written there, so
 * the panels name the owner record to repair (RU-10.1.2 v2 verify16 new-A). Null otherwise.
 */
export async function localBackupNotOwned(projectSlug: string): Promise<LocalBackupNotOwned | null> {
  const access = await localBackupAccess({ scope: 'user', relativePath: localBackupRelativePath(projectSlug, 'hooks.disabled.json') });
  return access?.notOwned ?? null;
}

/**
 * The list response field that names a project's local-only backup folder not known to be its own
 * — a fact of its own the panels word in the person's language, not an invalid config line for the
 * lint to call a parse error (RU-10.1.2 v2 #29). Empty without a project or when the folder is its own.
 */
export async function localBackupNotOwnedField(projectSlug?: string): Promise<{ localBackupNotOwned?: LocalBackupNotOwned }> {
  const notOwned = projectSlug ? await localBackupNotOwned(projectSlug) : null;
  return notOwned ? { localBackupNotOwned: notOwned } : {};
}

/**
 * Refuse a write to a project's local-only backup while an unfinished move holds it — on either
 * side. The other side's is withheld ({@link localBackupWithheld}); on the moving project's side
 * a write would land at its own slug, not where the journal keeps its record, and be lost or left
 * behind when the undo finishes — refused until then (RU-09.1.1 v2 verify32, owner answer 28 ⓑ).
 * A folder not known to be the project's is refused too: a turned-off item would join another
 * path's, and go with them when that path takes its folder back (verify16 new-A).
 */
export async function assertLocalBackupWritable(ref: HarnessPathRef): Promise<void> {
  const access = await localBackupAccess(ref);
  if (!access) return;
  if (access.hold) {
    const err = new Error(`an unfinished project move holds the turned-off local items at ${ref.relativePath} — undo it from the project list first`) as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_RECORD_HELD.code;
    throw err;
  }
  if (access.notOwned) {
    const why = access.notOwned.holder === 'unknown' ? 'cannot be read' : 'names another folder';
    const err = new Error(`the owner record ${access.notOwned.ownerFile} of the turned-off local items at ${ref.relativePath} ${why} — nothing was changed; repair or restore it first`) as NodeJS.ErrnoException & { cause?: string; details?: Record<string, unknown> };
    err.code = HARNESS_ERRORS.HARNESS_RECORD_HELD.code;
    err.cause = LOCAL_BACKUP_NOT_OWNED_CAUSE;
    err.details = { ownerFile: access.notOwned.ownerFile };
    throw err;
  }
}

/** The `cause` of a {@link assertLocalBackupWritable} refusal for a folder not known to be the project's. */
export const LOCAL_BACKUP_NOT_OWNED_CAUSE = 'local-backup-not-owned';

/**
 * Return the absolute path of a project's root folder. Any failure to resolve the
 * project (unknown slug, missing index, etc.) maps to HARNESS_ROOT_MISSING, so a
 * list skips the project layer and a single request is a uniform 404 — the harness
 * services resolve project roots here, never through projectService directly
 * (RU-10.1.2 v2 #19).
 *
 * The same place makes the turned-off local items at the slug this project's before they are
 * used — the settle the project's first read already did (`guardedBaselineService.ensure`),
 * again: another path of the same slug's are set aside (`~/.claude/local-disabled/.orphan-*`)
 * and this path's own come back — another path of the slug starts with none (RU-09.1.1 v2
 * verify18 #33 · verify19 new-A · verify20 new-A).
 */
export async function resolveProjectRoot(projectSlug: string): Promise<string> {
  if (!projectSlug) {
    const err = new Error('projectSlug is required for project scope') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_ROOT_MISSING.code;
    throw err;
  }
  try {
    const root = await projectService.resolveOriginalPath(projectSlug);
    try {
      await settleSlugRecord(localBackupDir(projectSlug), root);
    } catch {
      // Settled on a later resolve.
    }
    return root;
  } catch (error) {
    const wrapped = new Error(
      `Unable to resolve harness root for project "${projectSlug}": ${(error as Error).message}`,
    ) as NodeJS.ErrnoException;
    wrapped.code = HARNESS_ERRORS.HARNESS_ROOT_MISSING.code;
    throw wrapped;
  }
}

/** Return the absolute path to the project-scope harness root (`<project>/.claude`). */
export async function getProjectHarnessRoot(projectSlug: string): Promise<string> {
  return path.join(await resolveProjectRoot(projectSlug), '.claude');
}

export interface ResolvedHarnessPath {
  resolvedRoot: string;
  absolutePath: string;
}

/**
 * Resolve a `HarnessPathRef` to an absolute path, guaranteed to sit inside the
 * resolved root. Throws `HARNESS_PATH_DENIED` for any traversal attempt.
 */
export async function resolveHarnessPath(ref: HarnessPathRef): Promise<ResolvedHarnessPath> {
  const rel = ref.relativePath ?? '';

  // Reject absolute paths and null bytes before touching `path.join`, since
  // join would otherwise discard the root prefix (POSIX absolute) or let a
  // null byte slip through to fs APIs.
  if (rel.includes('\0')) {
    const err = new Error('null byte in relative path') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
  if (path.isAbsolute(rel)) {
    const err = new Error('absolute path not allowed') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
  // UNC inputs (`\\server\share`) on Windows: path.isAbsolute flags some of
  // these, but on POSIX it would not — reject the prefix defensively.
  if (rel.startsWith('\\\\') || rel.startsWith('//')) {
    const err = new Error('UNC path not allowed') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }

  // The local-only backups are a user-scope path, yet they stay at `<home>/.claude` when the
  // engine's config folder moves (verify34 new-A) — and a path naming them stays inside them.
  const localBackup = ref.scope === 'user' && isLocalBackupPath(rel);
  const resolvedRoot = ref.scope === 'user'
    ? path.resolve(localBackup ? path.dirname(getLocalBackupRoot()) : getUserHarnessRoot())
    : path.resolve(await getProjectHarnessRoot(ref.projectSlug ?? ''));

  const absolutePath = path.resolve(resolvedRoot, rel);
  const containingRoot = localBackup ? path.resolve(getLocalBackupRoot()) : resolvedRoot;

  // Containment check: absolutePath must be the root itself or sit beneath it.
  // `startsWith(root + sep)` avoids the false match where root="/a" and
  // absolutePath="/abc".
  if (absolutePath !== containingRoot && !absolutePath.startsWith(containingRoot + path.sep)) {
    const err = new Error('path escapes harness root') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }

  // The text check above cannot see links (RU-10.1.1 #10).
  if (ref.scope === 'project') {
    await assertProjectPathOnDisk(absolutePath, path.dirname(resolvedRoot));
  }

  return { resolvedRoot, absolutePath };
}

/** Where `p` lands on disk ({@link realTargetOnDisk}); a link loop is denied. */
async function realTargetOf(p: string): Promise<string> {
  try {
    return await realTargetOnDisk(p);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      (error as NodeJS.ErrnoException).code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    }
    throw error;
  }
}

/**
 * RU-10.1.1 #10 — link policy (owner decision 2026-10-27): a project-scope
 * path is followed only while its real location stays inside the project
 * root. A link committed to someone else's repository must not reach files
 * outside it. User-scope links (`~/.claude`, managed by the owner — dotfiles
 * managers, skill installers) are not checked.
 */
export async function assertProjectPathOnDisk(absolutePath: string, projectRoot: string): Promise<void> {
  const [real, realRoot] = await Promise.all([realTargetOf(absolutePath), realTargetOf(projectRoot)]);
  if (!isWithin(real, realRoot)) {
    const err = new Error('path leads outside the project through a link') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
}

/**
 * What a listing finds at `entryPath` once links are followed (RU-10.1.1
 * verify6 #16): its real location and kind, or null for a missing path, a
 * broken link, a loop, or — when `within` (a real path) is given — a real
 * location outside `within` (the #10 project policy; user scope passes none).
 */
export async function listedEntryTarget(
  entryPath: string,
  within?: string,
): Promise<{ key: string; isDirectory: boolean; isFile: boolean } | null> {
  try {
    const real = await fs.realpath(entryPath);
    if (within !== undefined && !isWithin(real, within)) return null;
    const stat = await fs.stat(real);
    return { key: comparablePath(real), isDirectory: stat.isDirectory(), isFile: stat.isFile() };
  } catch {
    return null;
  }
}

/**
 * The first link under `dir` (followed into linked folders, the way a
 * dereferencing copy reads them) whose real location is outside the project
 * root, or null. Same policy as `assertProjectPathOnDisk`.
 */
export async function findLinkOutsideProject(dir: string, projectRoot: string): Promise<string | null> {
  const realRoot = await realTargetOf(projectRoot);
  const visited = new Set<string>();
  const walk = async (current: string): Promise<string | null> => {
    const real = await realTargetOf(current);
    if (!isWithin(real, realRoot)) return current;
    if (visited.has(comparablePath(real))) return null;
    visited.add(comparablePath(real));
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const ent of entries) {
      const child = path.join(current, ent.name);
      if (ent.isSymbolicLink()) {
        const target = await realTargetOf(child);
        if (!isWithin(target, realRoot)) return child;
        const isDir = await fs.stat(child).then((s) => s.isDirectory(), () => false);
        if (isDir) {
          const found = await walk(child);
          if (found) return found;
        }
      } else if (ent.isDirectory()) {
        const found = await walk(child);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(dir);
}

/**
 * Test-only override for the `~/.hammoc` home root. Mirrors snippetPaths'
 * `HAMMOC_HOME_OVERRIDE`, so a test can redirect the methodology archive to a
 * temp dir and never touch the real home directory.
 */
const HAMMOC_HOME_OVERRIDE_ENV = 'HAMMOC_HOME_OVERRIDE';

/** Return the absolute path of `~/.hammoc` (honoring the test override). */
export function getHammocHomeRoot(): string {
  const override = process.env[HAMMOC_HOME_OVERRIDE_ENV];
  if (override && override.length > 0) {
    return path.join(override, '.hammoc');
  }
  return path.join(os.homedir(), '.hammoc');
}

/**
 * Story 43.5: resolve the per-project, per-methodology archive directory
 * `~/.hammoc/methodology-archive/{projectSlug}/{methodology}/` where a
 * transition moves the OUTGOING methodology's files (isolation, not deletion).
 *
 * Traversal-safe by construction: the slug is rejected for null bytes / path
 * separators (mirrors `resolveHammocRootForProject`) and the methodology must be
 * a REGISTERED value (`getMethodologyBundleDir` present) — never `'none'` or an
 * arbitrary/unregistered string — so neither path component can escape the
 * archive root or pollute the tree with a stray directory name.
 *
 * Returns both the per-project archive root and the methodology subdir so callers
 * can enumerate sibling methodologies (e.g. isMethodologyArchived) if needed.
 */
export async function resolveMethodologyArchivePath(
  projectSlug: string,
  methodology: Methodology,
): Promise<{ archiveRoot: string; methodologyArchiveDir: string }> {
  const archiveRoot = resolveMethodologyArchiveRoot(projectSlug);
  if (!getMethodologyBundleDir(methodology)) {
    const err = new Error(`invalid methodology for archive: ${methodology}`) as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
  const methodologyArchiveDir = path.join(archiveRoot, methodology);
  return { archiveRoot, methodologyArchiveDir };
}

/**
 * Story 43.5 (Epic 43 review 4R): resolve the per-project methodology-archive
 * ROOT `~/.hammoc/methodology-archive/{projectSlug}` — the parent holding every
 * methodology's archive for one project. Same slug validation as
 * `resolveMethodologyArchivePath` (which delegates here); no methodology
 * component, so full project deletion can remove the whole archive without
 * naming a registered methodology.
 */
export function resolveMethodologyArchiveRoot(projectSlug: string): string {
  if (!projectSlug || projectSlug.includes('\0')) {
    const err = new Error('invalid projectSlug') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
  if (projectSlug.includes('..') || projectSlug.includes('/') || projectSlug.includes('\\')) {
    const err = new Error('projectSlug must not contain path separators') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
  return path.join(getHammocHomeRoot(), 'methodology-archive', projectSlug);
}

/**
 * Story 29.1 (AC6): resolve the project-root `<projectRoot>/CLAUDE.md` path —
 * the single file in the harness workbench whose location sits OUTSIDE the
 * project's `.claude/` subtree, so `resolveHarnessPath` would reject it as a
 * traversal. This helper accepts only `projectSlug` (no caller-supplied
 * relative path) and returns the canonical CLAUDE.md location alongside the
 * project root, so traversal is impossible by construction.
 */
export async function resolveProjectClaudeMdPath(projectSlug: string): Promise<ResolvedHarnessPath> {
  if (!projectSlug || projectSlug.includes('\0')) {
    const err = new Error('invalid projectSlug') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
  // Reject traversal-bearing slugs before they reach projectService — defense in depth.
  if (projectSlug.includes('..') || projectSlug.includes('/') || projectSlug.includes('\\')) {
    const err = new Error('projectSlug must not contain path separators') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
  let projectRoot: string;
  try {
    projectRoot = await projectService.resolveOriginalPath(projectSlug);
  } catch (error) {
    const wrapped = new Error(
      `Unable to resolve project root for "${projectSlug}": ${(error as Error).message}`,
    ) as NodeJS.ErrnoException;
    wrapped.code = HARNESS_ERRORS.HARNESS_ROOT_MISSING.code;
    throw wrapped;
  }
  const resolvedRoot = path.resolve(projectRoot);
  const absolutePath = path.join(resolvedRoot, 'CLAUDE.md');
  return { resolvedRoot, absolutePath };
}

/**
 * Story 30.7 (Task A.5): resolve the project-root `<projectRoot>/.gitignore`
 * path. Like `resolveProjectClaudeMdPath`, `.gitignore` sits outside the
 * `.claude/` subtree, so `resolveHarnessPath` cannot reach it. This helper
 * accepts only `projectSlug` (no caller-supplied relative path), so traversal
 * is impossible by construction. Used by
 * `harnessShareScopeService.appendGitignorePattern()` to safely append
 * patterns like `**\/.claude/**\/*.local.*` when the sibling-save flow detects
 * the pattern is missing.
 */
export async function resolveProjectGitignorePath(projectSlug: string): Promise<ResolvedHarnessPath> {
  if (!projectSlug || projectSlug.includes('\0')) {
    const err = new Error('invalid projectSlug') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
  if (projectSlug.includes('..') || projectSlug.includes('/') || projectSlug.includes('\\')) {
    const err = new Error('projectSlug must not contain path separators') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
  let projectRoot: string;
  try {
    projectRoot = await projectService.resolveOriginalPath(projectSlug);
  } catch (error) {
    const wrapped = new Error(
      `Unable to resolve project root for "${projectSlug}": ${(error as Error).message}`,
    ) as NodeJS.ErrnoException;
    wrapped.code = HARNESS_ERRORS.HARNESS_ROOT_MISSING.code;
    throw wrapped;
  }
  const resolvedRoot = path.resolve(projectRoot);
  const absolutePath = path.join(resolvedRoot, '.gitignore');
  return { resolvedRoot, absolutePath };
}

/**
 * Story 31.1 (Task A.1): resolve the project-root
 * `<projectRoot>/.bmad-core/core-config.yaml` path. Like
 * `resolveProjectClaudeMdPath` / `resolveProjectGitignorePath`, the
 * `.bmad-core/` tree sits OUTSIDE the project's `.claude/` subtree, so
 * `resolveHarnessPath` would reject it as a traversal. This helper accepts
 * only `projectSlug` (no caller-supplied relative path), so traversal is
 * impossible by construction. Used by `bmadCoreConfigService` to read/patch
 * the single config file the BMad config form edits.
 */
export async function resolveBmadCoreConfigPath(projectSlug: string): Promise<ResolvedHarnessPath> {
  if (!projectSlug || projectSlug.includes('\0')) {
    const err = new Error('invalid projectSlug') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
  if (projectSlug.includes('..') || projectSlug.includes('/') || projectSlug.includes('\\')) {
    const err = new Error('projectSlug must not contain path separators') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
  let projectRoot: string;
  try {
    projectRoot = await projectService.resolveOriginalPath(projectSlug);
  } catch (error) {
    const wrapped = new Error(
      `Unable to resolve project root for "${projectSlug}": ${(error as Error).message}`,
    ) as NodeJS.ErrnoException;
    wrapped.code = HARNESS_ERRORS.HARNESS_ROOT_MISSING.code;
    throw wrapped;
  }
  const resolvedRoot = path.resolve(projectRoot);
  const absolutePath = path.join(resolvedRoot, '.bmad-core', 'core-config.yaml');
  return { resolvedRoot, absolutePath };
}

/**
 * Story 31.2 (Task A.1): resolve the context-builder manifest path
 * `<projectRoot>/.hammoc/context-builder.json`. Like the `.bmad-core/`
 * resolver, the `.hammoc/` tree sits OUTSIDE the project's `.claude/` subtree,
 * so `resolveHarnessPath` would reject it as a traversal. Accepts only
 * `projectSlug` (no caller-supplied relative path), so traversal is impossible
 * by construction. Used by `contextBuilderService` as the single manifest R/W
 * chokepoint (no other module touches this path via `fs`).
 */
export async function resolveContextBuilderManifestPath(
  projectSlug: string,
): Promise<ResolvedHarnessPath> {
  const { resolvedRoot } = await resolveHammocRootForProject(projectSlug);
  const absolutePath = path.join(resolvedRoot, '.hammoc', 'context-builder.json');
  return { resolvedRoot, absolutePath };
}

/**
 * Story 31.2 (Task A.1): resolve the generated script path
 * `<projectRoot>/.hammoc/hooks/context-builder.mjs`. Same traversal-proof
 * construction as `resolveContextBuilderManifestPath`. The generated `.mjs`
 * runs standalone at every session start, assembling the `additionalContext`
 * JSON the SessionStart hook emits.
 */
export async function resolveContextBuilderScriptPath(
  projectSlug: string,
): Promise<ResolvedHarnessPath> {
  const { resolvedRoot } = await resolveHammocRootForProject(projectSlug);
  return { resolvedRoot, absolutePath: contextBuilderScriptPathForRoot(resolvedRoot) };
}

/** The generated script's location under an ALREADY-RESOLVED project root (BS-38:
 *  the Codex engine runs it for a new thread, keyed by its working directory). */
export function contextBuilderScriptPathForRoot(projectRoot: string): string {
  return path.join(projectRoot, '.hammoc', 'hooks', 'context-builder.mjs');
}

/**
 * Shared resolver tail for the two `.hammoc/` helpers above — validates the
 * slug (no null byte / path separators) and resolves the project root. Returns
 * `resolvedRoot` = the project root (NOT `.hammoc/`), so each caller appends its
 * own suffix; this keeps the traversal guard in one place.
 */
async function resolveHammocRootForProject(projectSlug: string): Promise<ResolvedHarnessPath> {
  if (!projectSlug || projectSlug.includes('\0')) {
    const err = new Error('invalid projectSlug') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
  if (projectSlug.includes('..') || projectSlug.includes('/') || projectSlug.includes('\\')) {
    const err = new Error('projectSlug must not contain path separators') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
  let projectRoot: string;
  try {
    projectRoot = await projectService.resolveOriginalPath(projectSlug);
  } catch (error) {
    const wrapped = new Error(
      `Unable to resolve project root for "${projectSlug}": ${(error as Error).message}`,
    ) as NodeJS.ErrnoException;
    wrapped.code = HARNESS_ERRORS.HARNESS_ROOT_MISSING.code;
    throw wrapped;
  }
  const resolvedRoot = path.resolve(projectRoot);
  return { resolvedRoot, absolutePath: resolvedRoot };
}
