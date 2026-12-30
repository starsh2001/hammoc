/**
 * ISSUE-195: project archive. A project the owner no longer works on is packed into one
 * compressed file under Hammoc's data folder, then its originals are removed to free their
 * space; a restore puts every file back where it was, and the project is on the list again.
 *
 * What goes into the archive (tar + gzip — any tar tool opens it):
 *   · the project folder, minus folders rebuilt from its own files (dependency installs,
 *     build output, caches — `isRebuildableDir`)
 *   · its Claude record folder (`<config>/projects/<slug>`) and each Claude session's engine
 *     folders (file-history, session-env)
 *   · each Codex session's rollout file
 *   · its script-runner records
 *
 * What stays: the small records Hammoc keeps by the project's path in its data folder (the
 * methodology archive, the guarded baseline, turned-off local hooks and MCP servers) — an
 * unregister-only delete keeps them marked as this path's, and a restore at the same path picks
 * them up. Codex's own thread index (its state database) keeps its rows: the rollouts come back
 * to the paths those rows name.
 *
 * Order — nothing is removed until the archive has been read back and found whole:
 *   1. refuse what cannot be archived now (`judgeBlock`)
 *   2. stop the project's conversations and close its engines and terminals (as a delete does),
 *      so the records are final
 *   3. list every file, write the archive while hashing each file, read the archive back and
 *      compare every file's hash, list again — a file that changed meanwhile stops here
 *      (all of it under the project's session-index lock, so no index write lands in between)
 *   4. remove the originals through the project delete (unregister-only, Codex threads kept),
 *      then the rollouts and the project folder
 */

import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import tar from 'tar-stream';
import type {
  ProjectArchiveBlock,
  ProjectArchiveExcludedDir,
  ProjectArchiveListResponse,
  ProjectArchivePreview,
  ProjectArchiveResponse,
  ProjectArchiveRestoreResponse,
  ProjectArchiveSummary,
} from '@hammoc/shared';
import { projectService } from './projectService.js';
import { SessionService, sessionService } from './sessionService.js';
import { scriptRunnerHub } from './scriptRunnerHubService.js';
import { promptScheduleService } from './promptScheduleService.js';
import { ptyService } from './ptyService.js';
import { relocationGate } from './projectRelocationGate.js';
import { deleteProjectWithRecords } from './projectAdminService.js';
import { getProjectDir as runnerProjectDir } from './scriptRunner/paths.js';
import { getHammocHomeRoot } from '../utils/harnessPaths.js';
import { hammocSelfProtectedRoots, protectedRootWithin } from '../utils/hammocSelfRoots.js';
import { isWithin, samePath } from '../utils/pathContainment.js';
import { projectSlugKey } from '../utils/claudeProjectSlug.js';
import { broadcastProjectListChange, getActiveStreamMetaByProject, stopProjectConversations } from '../handlers/websocket.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('projectArchiveService');

const ARCHIVES_DIR_NAME = 'project-archives';
const MANIFEST_FILE = 'manifest.json';
const ARCHIVE_FILE = 'archive.tar.gz';
const FORMAT_VERSION = 1;

/** Folder names that are always rebuilt from the project's own files. */
const ALWAYS_REBUILDABLE = new Set([
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.turbo',
  '.parcel-cache',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.gradle',
]);

// ── types ──

type RootGroup = 'project' | 'claude-records' | 'claude-engine' | 'codex-rollout' | 'runner';

/** A place the archive takes files from — and a restore puts them back to. */
interface ArchiveRoot {
  /** The first segment of every entry name under it. */
  key: string;
  path: string;
  kind: 'dir' | 'file';
  group: RootGroup;
}

type EntryType = 'file' | 'directory' | 'symlink';

interface ManifestEntry {
  /** `<root key>` or `<root key>/<relative path with />`. */
  name: string;
  type: EntryType;
  size: number;
  mtimeMs: number;
  mode: number;
  sha256?: string;
  linkname?: string;
  /** A symlink that leads to a folder (made as a junction on Windows when restored). */
  linkDir?: boolean;
}

interface ArchiveManifest {
  formatVersion: number;
  archiveId: string;
  name: string;
  projectSlug: string;
  projectPath: string;
  archivedAt: string;
  roots: ArchiveRoot[];
  entries: ManifestEntry[];
  excluded: ProjectArchiveExcludedDir[];
  archiveBytes: number;
  originalBytes: number;
  claudeSessions: number;
  codexSessions: number;
  projectFolderLeft?: boolean;
}

interface Inventory {
  roots: ArchiveRoot[];
  /** Entries with the absolute path each comes from. */
  entries: Array<ManifestEntry & { abs: string }>;
  excluded: ProjectArchiveExcludedDir[];
  claudeSessions: number;
  codexSessions: number;
  /** Rollout files, removed after the archive is made. */
  rollouts: string[];
  /** Symlinks inside the project folder — unlinked before the folder is removed, never followed. */
  projectLinks: string[];
}

export class ProjectArchiveError extends Error {
  constructor(
    readonly code: 'not-found' | 'changed' | 'verify-failed' | 'target-exists' | 'corrupt' | ProjectArchiveBlock['code'],
    message: string,
    readonly path?: string,
  ) {
    super(message);
    this.name = 'ProjectArchiveError';
  }
}

/** Archives and restores running now — by project (slug key) and by archive id. */
const busy = new Set<string>();

/** ISSUE-197: whether an archive or a restore is running now — a safe restart waits for it. */
export function isProjectArchiveWorkRunning(): boolean {
  return busy.size > 0;
}

// ── paths ──

export function projectArchivesDir(): string {
  return path.join(getHammocHomeRoot(), ARCHIVES_DIR_NAME);
}

function isValidArchiveId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && !id.includes('..') && id.length <= 120;
}

function archiveFolder(archiveId: string): string {
  if (!isValidArchiveId(archiveId)) throw new ProjectArchiveError('not-found', `no archive "${archiveId}"`);
  return path.join(projectArchivesDir(), archiveId);
}

function stamp(date: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

async function newArchiveId(name: string, now: Date): Promise<string> {
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 60) || 'project';
  const base = `${stamp(now)}-${safe}`;
  for (let i = 1; ; i++) {
    const id = i === 1 ? base : `${base}-${i}`;
    if (!existsSync(path.join(projectArchivesDir(), id))) return id;
  }
}

// ── inventory ──

async function isRebuildableDir(dir: string, name: string): Promise<boolean> {
  if (ALWAYS_REBUILDABLE.has(name)) return true;
  const parent = path.dirname(dir);
  if (name === 'target') {
    // Rust (Cargo) and Maven build output — only beside the file that rebuilds it.
    return existsSync(path.join(parent, 'Cargo.toml')) || existsSync(path.join(parent, 'pom.xml'));
  }
  if (name === '.venv' || name === 'venv') return existsSync(path.join(dir, 'pyvenv.cfg'));
  return false;
}

/** Total bytes of the files under `dir` (links not followed). */
async function treeBytes(dir: string): Promise<number> {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let names: string[];
    try {
      names = await fs.readdir(current);
    } catch {
      continue;
    }
    for (const n of names) {
      const abs = path.join(current, n);
      const st = await fs.lstat(abs).catch(() => null);
      if (!st) continue;
      if (st.isDirectory()) stack.push(abs);
      else if (st.isFile()) total += st.size;
    }
  }
  return total;
}

async function entryOf(abs: string, name: string, st: import('node:fs').Stats): Promise<(ManifestEntry & { abs: string }) | null> {
  const base = { name, mtimeMs: st.mtimeMs, mode: st.mode & 0o777, abs };
  if (st.isSymbolicLink()) {
    const linkname = await fs.readlink(abs);
    const linkDir = await fs.stat(abs).then((s) => s.isDirectory(), () => false);
    return { ...base, type: 'symlink', size: 0, linkname, ...(linkDir ? { linkDir } : {}) };
  }
  if (st.isDirectory()) return { ...base, type: 'directory', size: 0 };
  if (st.isFile()) return { ...base, type: 'file', size: st.size };
  return null; // sockets, pipes, devices — nothing to keep
}

/** Every entry under one root (the root itself first). Links are kept as links, never followed. */
async function walkRoot(
  root: ArchiveRoot,
  out: Inventory,
  options: { skipRebuildable: boolean },
): Promise<void> {
  const st = await fs.lstat(root.path).catch(() => null);
  if (!st) return;
  const top = await entryOf(root.path, root.key, st);
  if (!top) return;
  out.roots.push(root);
  out.entries.push(top);
  if (top.type !== 'directory') return;
  const stack: Array<{ abs: string; rel: string }> = [{ abs: root.path, rel: '' }];
  while (stack.length > 0) {
    const { abs: dir, rel } = stack.pop()!;
    const names = (await fs.readdir(dir)).sort();
    for (const n of names) {
      const abs = path.join(dir, n);
      const childRel = rel ? `${rel}/${n}` : n;
      const cst = await fs.lstat(abs).catch(() => null);
      if (!cst) continue;
      if (cst.isDirectory() && options.skipRebuildable && (await isRebuildableDir(abs, n))) {
        out.excluded.push({ path: childRel, bytes: await treeBytes(abs) });
        continue;
      }
      const e = await entryOf(abs, `${root.key}/${childRel}`, cst);
      if (!e) continue;
      out.entries.push(e);
      if (e.type === 'symlink' && root.group === 'project') out.projectLinks.push(abs);
      if (e.type === 'directory') stack.push({ abs, rel: childRel });
    }
  }
}

async function buildInventory(projectSlug: string, projectPath: string): Promise<Inventory> {
  const inv: Inventory = { roots: [], entries: [], excluded: [], claudeSessions: 0, codexSessions: 0, rollouts: [], projectLinks: [] };
  await walkRoot({ key: 'project', path: projectPath, kind: 'dir', group: 'project' }, inv, { skipRebuildable: true });
  await walkRoot({ key: 'claude-records', path: sessionService.getProjectDir(projectSlug), kind: 'dir', group: 'claude-records' }, inv, { skipRebuildable: false });
  const sessions = await sessionService.listProjectSessions(projectSlug);
  let engineIndex = 0;
  let codexIndex = 0;
  for (const s of [...sessions].sort((a, b) => a.sessionId.localeCompare(b.sessionId))) {
    if (s.codex) {
      inv.codexSessions++;
      const rollout = await sessionService.locateCodexRollout(s.sessionId, s.codexRolloutPath);
      if (!rollout) continue;
      const before = inv.roots.length;
      await walkRoot({ key: `codex-${codexIndex++}`, path: rollout, kind: 'file', group: 'codex-rollout' }, inv, { skipRebuildable: false });
      if (inv.roots.length > before) inv.rollouts.push(rollout);
      continue;
    }
    inv.claudeSessions++;
    for (const folder of sessionService.claudeEngineFoldersOf(s.sessionId)) {
      if (!existsSync(folder)) continue;
      await walkRoot({ key: `claude-engine-${engineIndex++}`, path: folder, kind: 'dir', group: 'claude-engine' }, inv, { skipRebuildable: false });
    }
  }
  const runnerDir = runnerProjectDir(projectSlug);
  await walkRoot({ key: 'runner', path: runnerDir, kind: 'dir', group: 'runner' }, inv, { skipRebuildable: false });
  return inv;
}

/** Whether two listings name the same entries with the same contents (folders by presence). */
function sameInventory(a: Inventory, b: Inventory): boolean {
  if (a.entries.length !== b.entries.length) return false;
  const byName = new Map(b.entries.map((e) => [e.name, e]));
  for (const e of a.entries) {
    const o = byName.get(e.name);
    if (!o || o.type !== e.type) return false;
    if (e.type === 'file' && (o.size !== e.size || o.mtimeMs !== e.mtimeMs)) return false;
    if (e.type === 'symlink' && o.linkname !== e.linkname) return false;
  }
  return true;
}

// ── archive file ──

function packEntry(pack: tar.Pack, header: tar.Headers, content?: Readable, onData?: (chunk: Buffer) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const sink = pack.entry(header, (err) => (err ? reject(err) : resolve()));
    if (!content) {
      sink.end();
      return;
    }
    content.on('error', reject);
    if (onData) content.on('data', onData);
    content.pipe(sink);
  });
}

/** Write every entry into `file`, hashing each file as it is read. */
async function writeArchive(file: string, entries: Inventory['entries']): Promise<ManifestEntry[]> {
  const pack = tar.pack();
  const done = pipeline(pack, zlib.createGzip({ level: 6 }), createWriteStream(file));
  const written: ManifestEntry[] = [];
  try {
    for (const e of entries) {
      const { abs, ...entry } = e;
      const mtime = new Date(e.mtimeMs);
      if (e.type === 'directory') {
        await packEntry(pack, { name: `${e.name}/`, type: 'directory', mode: e.mode || 0o755, mtime });
      } else if (e.type === 'symlink') {
        await packEntry(pack, { name: e.name, type: 'symlink', linkname: e.linkname ?? '', mode: e.mode || 0o777, mtime });
      } else {
        const hash = crypto.createHash('sha256');
        try {
          await packEntry(pack, { name: e.name, type: 'file', size: e.size, mode: e.mode || 0o644, mtime }, createReadStream(abs), (c) => hash.update(c));
        } catch (err) {
          // A file whose size no longer matches the listing changed while it was read.
          throw new ProjectArchiveError('changed', `${abs} changed while it was being archived (${err instanceof Error ? err.message : String(err)})`, abs);
        }
        entry.sha256 = hash.digest('hex');
      }
      written.push(entry);
    }
    pack.finalize();
  } catch (err) {
    pack.destroy(err as Error);
    await done.catch(() => {});
    throw err;
  }
  await done;
  return written;
}

/** Read every entry of `file` and call `onEntry` with its header and content. */
async function readArchive(
  file: string,
  onEntry: (header: tar.Headers, content: Readable) => Promise<void>,
): Promise<void> {
  const extract = tar.extract();
  extract.on('entry', (header, content, next) => {
    // Listened for before the handler reads: tar-stream's entry streams (readable-stream 3)
    // have no `readableEnded`, so an end that came during the handler is known only this way.
    const ended = new Promise<void>((resolve) => content.once('end', () => resolve()));
    onEntry(header, content).then(
      () => {
        content.resume(); // drain whatever the handler did not read
        void ended.then(() => next());
      },
      (err) => next(err),
    );
  });
  await pipeline(createReadStream(file), zlib.createGunzip(), extract);
}

function headerName(header: tar.Headers): string {
  return header.name.replace(/\/+$/, '');
}

async function hashStream(content: Readable): Promise<{ sha256: string; size: number }> {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of content) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return { sha256: hash.digest('hex'), size };
}

/** Read the archive back and compare every entry with what was written. */
async function verifyArchive(file: string, entries: readonly ManifestEntry[]): Promise<void> {
  const expected = new Map(entries.map((e) => [e.name, e]));
  const seen = new Set<string>();
  await readArchive(file, async (header, content) => {
    const name = headerName(header);
    const e = expected.get(name);
    if (!e || seen.has(name)) throw new ProjectArchiveError('verify-failed', `unexpected entry ${name} in the archive`);
    seen.add(name);
    if (e.type === 'file') {
      const got = await hashStream(content);
      if (got.size !== e.size || got.sha256 !== e.sha256) throw new ProjectArchiveError('verify-failed', `${name} does not match what was written`);
    } else if (e.type === 'symlink' && (header.linkname ?? '') !== (e.linkname ?? '')) {
      throw new ProjectArchiveError('verify-failed', `link ${name} does not match what was written`);
    }
  });
  if (seen.size !== expected.size) throw new ProjectArchiveError('verify-failed', `the archive holds ${seen.size} of ${expected.size} entries`);
}

// ── manifest ──

async function readManifest(archiveId: string): Promise<ArchiveManifest> {
  const folder = archiveFolder(archiveId);
  let raw: string;
  try {
    raw = await fs.readFile(path.join(folder, MANIFEST_FILE), 'utf8');
  } catch {
    throw new ProjectArchiveError('not-found', `no archive "${archiveId}"`);
  }
  const m = JSON.parse(raw) as ArchiveManifest;
  if (m.formatVersion !== FORMAT_VERSION || !Array.isArray(m.roots) || !Array.isArray(m.entries)) {
    throw new ProjectArchiveError('corrupt', `the manifest of archive "${archiveId}" is not one this Hammoc reads`);
  }
  return m;
}

async function writeManifest(folder: string, manifest: ArchiveManifest): Promise<void> {
  const tmp = path.join(folder, `${MANIFEST_FILE}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(manifest, null, 2), 'utf8');
  await fs.rename(tmp, path.join(folder, MANIFEST_FILE));
}

function summaryOf(m: ArchiveManifest): ProjectArchiveSummary {
  return {
    archiveId: m.archiveId,
    name: m.name,
    projectSlug: m.projectSlug,
    projectPath: m.projectPath,
    archivedAt: m.archivedAt,
    archiveBytes: m.archiveBytes,
    originalBytes: m.originalBytes,
    claudeSessions: m.claudeSessions,
    codexSessions: m.codexSessions,
    ...(m.projectFolderLeft ? { projectFolderLeft: true } : {}),
  };
}

// ── checks ──

async function judgeBlock(projectSlug: string, projectPath: string): Promise<ProjectArchiveBlock | undefined> {
  if (busy.has(projectSlugKey(projectSlug))) return { code: 'busy' };
  if (scriptRunnerHub.liveRunCount(projectSlug) > 0) return { code: 'runner-active' };
  if (relocationGate.blocksProject(projectSlug, projectPath) || relocationGate.isUnfinishedSlug(projectSlug)) return { code: 'relocation' };
  const held = await protectedRootWithin(projectPath, hammocSelfProtectedRoots());
  if (held) return { code: 'self-protected', path: held };
  // The archive's archive folder lives in Hammoc's data folder — inside that, refused above.
  for (const other of await projectService.scanProjects()) {
    if (projectSlugKey(other.projectSlug) === projectSlugKey(projectSlug)) continue;
    if (!samePath(other.originalPath, projectPath) && isWithin(other.originalPath, projectPath)) {
      return { code: 'nested-project', path: other.originalPath };
    }
  }
  return undefined;
}

async function resolveProject(projectSlug: string): Promise<{ projectSlug: string; projectPath: string }> {
  const info = await projectService.resolveProjectInfo(projectSlug);
  if (!info) throw new ProjectArchiveError('not-found', `no project "${projectSlug}"`);
  const st = await fs.stat(info.originalPath).catch(() => null);
  if (!st?.isDirectory()) throw new ProjectArchiveError('not-found', `the folder of project "${projectSlug}" is not there`);
  return { projectSlug: info.projectSlug, projectPath: info.originalPath };
}

async function activeScheduleCount(projectSlug: string): Promise<number> {
  const key = projectSlugKey(projectSlug);
  const { entries } = await promptScheduleService.list();
  return entries.filter((e) => projectSlugKey(e.target.projectSlug) === key).length;
}

function bytesOf(entries: ReadonlyArray<ManifestEntry>, roots: ReadonlyArray<ArchiveRoot>, groups: ReadonlyArray<RootGroup>): number {
  const keys = new Set(roots.filter((r) => groups.includes(r.group)).map((r) => r.key));
  return entries.reduce((sum, e) => (e.type === 'file' && keys.has(e.name.split('/')[0]) ? sum + e.size : sum), 0);
}

// ── public ──

export async function previewArchive(projectSlug: string): Promise<ProjectArchivePreview> {
  const project = await resolveProject(projectSlug);
  const inv = await buildInventory(project.projectSlug, project.projectPath);
  const blocked = await judgeBlock(project.projectSlug, project.projectPath);
  const projectKeys = new Set(inv.roots.filter((r) => r.group === 'project').map((r) => r.key));
  return {
    projectSlug: project.projectSlug,
    projectPath: project.projectPath,
    name: path.basename(project.projectPath),
    projectBytes: bytesOf(inv.entries, inv.roots, ['project']),
    projectFiles: inv.entries.filter((e) => e.type === 'file' && projectKeys.has(e.name.split('/')[0])).length,
    excluded: inv.excluded,
    excludedBytes: inv.excluded.reduce((s, x) => s + x.bytes, 0),
    claudeSessions: inv.claudeSessions,
    codexSessions: inv.codexSessions,
    recordBytes: bytesOf(inv.entries, inv.roots, ['claude-records', 'claude-engine', 'codex-rollout']),
    runnerRecordBytes: bytesOf(inv.entries, inv.roots, ['runner']),
    activeSchedules: await activeScheduleCount(project.projectSlug),
    answeringConversations: getActiveStreamMetaByProject(project.projectSlug).length,
    ...(blocked ? { blocked } : {}),
  };
}

/** Remove a folder tree without following any link inside it: the links go first. */
async function removeTree(folder: string, links: readonly string[]): Promise<void> {
  for (const link of links) {
    const st = await fs.lstat(link).catch(() => null);
    if (!st?.isSymbolicLink()) continue;
    // A directory junction / link on Windows is removed with rmdir, a file link with unlink.
    await fs.unlink(link).catch(() => fs.rmdir(link));
  }
  await fs.rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}

export async function archiveProject(projectSlug: string, now: Date = new Date()): Promise<ProjectArchiveResponse> {
  const project = await resolveProject(projectSlug);
  const slug = project.projectSlug;
  const blocked = await judgeBlock(slug, project.projectPath);
  if (blocked) throw new ProjectArchiveError(blocked.code, `project "${slug}" cannot be archived now (${blocked.code})`, blocked.path);
  const key = projectSlugKey(slug);
  busy.add(key);
  let folder: string | undefined;
  try {
    // Records final: what a turn or an engine writes as it ends lands before the listing.
    const [conversations, closedTerminals] = await Promise.all([stopProjectConversations(slug), ptyService.closeProjectSessions(slug)]);

    const name = path.basename(project.projectPath);
    const archiveId = await newArchiveId(name, now);
    folder = path.join(projectArchivesDir(), archiveId);
    await fs.mkdir(folder, { recursive: true });
    const archiveFile = path.join(folder, ARCHIVE_FILE);
    const partial = `${archiveFile}.partial`;

    let inv!: Inventory;
    let written!: ManifestEntry[];
    let captureError: unknown;
    // Under the session-index lock: an index write (a list read's backfill) queued meanwhile
    // runs after the capture, and the second listing compares like with like.
    await SessionService.runUnderIndexLock(slug, async () => {
      try {
        inv = await buildInventory(slug, project.projectPath);
        written = await writeArchive(partial, inv.entries);
        await fs.rename(partial, archiveFile);
        await verifyArchive(archiveFile, written);
        const again = await buildInventory(slug, project.projectPath);
        if (!sameInventory(inv, again)) {
          throw new ProjectArchiveError('changed', `a file of project "${slug}" changed while it was being archived — nothing was removed`);
        }
      } catch (err) {
        captureError = err;
      }
    });
    if (captureError) throw captureError;

    const manifest: ArchiveManifest = {
      formatVersion: FORMAT_VERSION,
      archiveId,
      name,
      projectSlug: slug,
      projectPath: project.projectPath,
      archivedAt: now.toISOString(),
      roots: inv.roots,
      entries: written,
      excluded: inv.excluded,
      archiveBytes: (await fs.stat(archiveFile)).size,
      originalBytes: written.reduce((s, e) => s + (e.type === 'file' ? e.size : 0), 0),
      claudeSessions: inv.claudeSessions,
      codexSessions: inv.codexSessions,
    };
    await writeManifest(folder, manifest);

    // The originals go — the project delete first (records, engines, reservations, runner
    // records, notices to every screen), unregister-only so the path's kept records stay.
    // From here the archive is kept whatever follows: a delete that throws may have removed
    // part of the originals already.
    const archiveFolderPath = folder;
    folder = undefined;
    const removed = await deleteProjectWithRecords(slug, false, { keepCodexThreads: true });
    if (!removed.ok) {
      // A refused delete removed nothing (its refusals come before the first removal).
      await fs.rm(archiveFolderPath, { recursive: true, force: true }).catch(() => {});
      throw new ProjectArchiveError(
        removed.reason === 'runner-active' ? 'runner-active' : removed.reason === 'self-protected' ? 'self-protected' : 'not-found',
        `the project could not be removed after it was archived (${removed.reason}) — nothing was removed`,
        removed.reason === 'self-protected' ? removed.protectedPath : undefined,
      );
    }

    const left: string[] = [];
    for (const rollout of inv.rollouts) {
      await fs.rm(rollout, { force: true }).catch((err) => {
        log.warn(`archive ${archiveId}: rollout ${rollout} not removed: ${String(err)}`);
        left.push(rollout);
      });
    }
    for (const root of inv.roots.filter((r) => r.group === 'claude-engine')) {
      await fs.rm(root.path, { recursive: true, force: true }).catch(() => left.push(root.path));
    }
    if (removed.runnerRecords !== 'deleted') left.push(runnerProjectDir(slug));
    try {
      await removeTree(project.projectPath, inv.projectLinks);
    } catch (err) {
      log.warn(`archive ${archiveId}: project folder ${project.projectPath} not removed: ${String(err)}`);
      left.push(project.projectPath);
      manifest.projectFolderLeft = true;
      await writeManifest(path.join(projectArchivesDir(), archiveId), manifest).catch(() => {});
    }
    log.info(`archived project ${slug} as ${archiveId}: ${manifest.entries.length} entries, ${manifest.originalBytes} → ${manifest.archiveBytes} bytes`);
    return {
      archive: summaryOf(manifest),
      stoppedTurns: conversations.stoppedTurns + removed.stoppedTurns,
      closedTerminals: closedTerminals + removed.closedTerminals,
      cancelledSchedules: removed.cancelledSchedules,
      ...(left.length > 0 ? { left } : {}),
    };
  } finally {
    if (folder) await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
    busy.delete(key);
  }
}

export async function listArchives(): Promise<ProjectArchiveListResponse> {
  const dir = projectArchivesDir();
  const archives: ProjectArchiveSummary[] = [];
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  for (const id of names) {
    if (!isValidArchiveId(id) || busy.has(`archive:${id}`)) continue;
    try {
      archives.push(summaryOf(await readManifest(id)));
    } catch {
      // An archive still being written, or a folder that is not one — not listed.
    }
  }
  archives.sort((a, b) => b.archivedAt.localeCompare(a.archivedAt));
  return { archives, archiveDir: dir };
}

/** Where an entry goes back to. */
function targetOf(entry: ManifestEntry, roots: ReadonlyMap<string, ArchiveRoot>): string {
  const [key, ...rest] = entry.name.split('/');
  const root = roots.get(key);
  if (!root) throw new ProjectArchiveError('corrupt', `entry ${entry.name} has no root`);
  if (rest.length === 0) return root.path;
  if (rest.some((seg) => seg === '' || seg === '.' || seg === '..')) throw new ProjectArchiveError('corrupt', `entry ${entry.name} leaves its root`);
  const target = path.join(root.path, ...rest);
  if (!isWithin(target, root.path)) throw new ProjectArchiveError('corrupt', `entry ${entry.name} leaves its root`);
  return target;
}

export async function restoreArchive(archiveId: string): Promise<ProjectArchiveRestoreResponse> {
  const manifest = await readManifest(archiveId);
  const busyKey = `archive:${archiveId}`;
  const projectKey = projectSlugKey(manifest.projectSlug);
  if (busy.has(busyKey) || busy.has(projectKey)) throw new ProjectArchiveError('busy', `archive "${archiveId}" is being worked on`);
  busy.add(busyKey);
  busy.add(projectKey);
  const created: string[] = [];
  try {
    // Nothing is written over: every place a root goes back to must be free.
    for (const root of manifest.roots) {
      if (await fs.lstat(root.path).then(() => true, () => false)) {
        throw new ProjectArchiveError('target-exists', `${root.path} is already there — move or remove it, then restore again`, root.path);
      }
    }
    const roots = new Map(manifest.roots.map((r) => [r.key, r]));
    const byName = new Map(manifest.entries.map((e) => [e.name, e]));
    const seen = new Set<string>();
    const times: Array<{ target: string; mtimeMs: number; dir: boolean }> = [];
    const file = path.join(archiveFolder(archiveId), ARCHIVE_FILE);
    for (const root of manifest.roots) created.push(root.path);

    await readArchive(file, async (header, content) => {
      const name = headerName(header);
      const entry = byName.get(name);
      if (!entry || seen.has(name)) throw new ProjectArchiveError('corrupt', `unexpected entry ${name} in the archive`);
      seen.add(name);
      const target = targetOf(entry, roots);
      if (entry.type === 'directory') {
        await fs.mkdir(target, { recursive: true });
        times.push({ target, mtimeMs: entry.mtimeMs, dir: true });
        return;
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      if (entry.type === 'symlink') {
        const type = entry.linkDir ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file';
        await fs.symlink(entry.linkname ?? '', target, type);
        return;
      }
      const hash = crypto.createHash('sha256');
      let size = 0;
      content.on('data', (c: Buffer) => {
        hash.update(c);
        size += c.length;
      });
      await pipeline(content, createWriteStream(target, { flags: 'wx' }));
      if (size !== entry.size || hash.digest('hex') !== entry.sha256) {
        throw new ProjectArchiveError('corrupt', `${name} in the archive does not match its manifest`);
      }
      times.push({ target, mtimeMs: entry.mtimeMs, dir: false });
    });
    if (seen.size !== byName.size) throw new ProjectArchiveError('corrupt', `the archive holds ${seen.size} of ${byName.size} entries`);

    // Modification times back as they were (a paused runner run resumes by its records' times);
    // folders last and deepest first, as writing into one changes its time.
    times.sort((a, b) => Number(a.dir) - Number(b.dir) || b.target.length - a.target.length);
    for (const t of times) {
      const when = new Date(t.mtimeMs);
      await fs.utimes(t.target, when, when).catch(() => {});
    }

    created.length = 0; // restored: nothing to take back
    await fs.rm(archiveFolder(archiveId), { recursive: true, force: true }).catch((err) => {
      log.warn(`archive ${archiveId} restored but its folder was not removed: ${String(err)}`);
    });
    log.info(`restored archive ${archiveId} to ${manifest.projectPath} (${seen.size} entries)`);
    broadcastProjectListChange(manifest.projectSlug, 'created');
    return {
      projectSlug: manifest.projectSlug,
      projectPath: manifest.projectPath,
      restoredFiles: manifest.entries.filter((e) => e.type === 'file').length,
    };
  } catch (err) {
    // Take back what this restore wrote: each root was free before it began.
    for (const p of created) await fs.rm(p, { recursive: true, force: true }).catch(() => {});
    if (err instanceof ProjectArchiveError) throw err;
    throw new ProjectArchiveError('corrupt', `restore of archive "${archiveId}" failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    busy.delete(busyKey);
    busy.delete(projectKey);
  }
}

export async function deleteArchive(archiveId: string): Promise<{ archiveId: string; freedBytes: number }> {
  const manifest = await readManifest(archiveId);
  const busyKey = `archive:${archiveId}`;
  if (busy.has(busyKey)) throw new ProjectArchiveError('busy', `archive "${archiveId}" is being worked on`);
  busy.add(busyKey);
  try {
    await fs.rm(archiveFolder(archiveId), { recursive: true, force: true });
    log.info(`deleted archive ${archiveId} (${manifest.projectPath})`);
    return { archiveId, freedBytes: manifest.archiveBytes };
  } finally {
    busy.delete(busyKey);
  }
}

/** Test seam: forget archives and restores marked running. */
export function resetProjectArchiveStateForTests(): void {
  busy.clear();
}
