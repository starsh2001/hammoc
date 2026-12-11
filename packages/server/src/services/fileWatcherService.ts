/**
 * File Watcher Service
 * Watches the file an editor has open and broadcasts external-change events to
 * the sockets that have it open (one room per open file). Each file is watched
 * under a reference count so every editor showing it shares one chokidar
 * instance, and the watcher closes when the last of them closes the file.
 *
 * Self-write suppression: when Hammoc itself writes a file via fileSystemService,
 * chokidar would normally echo that change back to the originating client and
 * cause an "external change" banner on their own save. Callers must invoke
 * noteLocalWrite(absolutePath) immediately after writing — each watcher keeps its
 * first event for a path noted within the last SELF_WRITE_WINDOW_MS from the
 * saving socket only. The saving socket is the argument or, failing that, the
 * running REST request's `X-Hammoc-Socket-Id` (SR-C v2 #3); a write no browser
 * made (an MCP tool, a server job) is news to every viewer.
 *
 * Story 28.0.5: extended with harness-scope watchers over ~/.claude (user) and
 * <project>/.claude (project). Harness watchers emit `harness:external-change`
 * on dedicated rooms and share the same self-write-suppression map so writes
 * coming out of harnessService do not echo back to the originating client.
 * They watch only what the harness reads (SR-C v2 #1·#2): the entries of
 * {@link HARNESS_ROOT_ENTRIES} — never the engine's own data beside them
 * (`~/.claude/projects` transcripts, `file-history`, `<project>/.claude/worktrees`
 * checkouts).
 *
 * Story BS-35: a project relocation PAUSES watchers instead of closing them —
 * the entry and its reference count stay (they mirror socket room membership,
 * and a repeated subscribe from the same socket is ignored, so a closed entry
 * could never be re-armed by the client), only the chokidar instance closes. A
 * subscribe that arrives while paused records the entry without resolving any
 * path; resume opens every entry still referenced.
 */

import chokidar, { type FSWatcher } from 'chokidar';
import path from 'path';
import type { HarnessScope, HarnessExternalChangeEvent } from '@hammoc/shared';
import { getIO } from '../handlers/websocket.js';
import { createLogger } from '../utils/logger.js';
import { getUserHarnessRoot, getProjectHarnessRoot, getEngineConfigPath, getLocalBackupRoot } from '../utils/harnessPaths.js';
import { projectSlugKey } from '../utils/claudeProjectSlug.js';
import { currentOriginSocketId } from '../utils/requestOrigin.js';

const log = createLogger('fileWatcher');

interface OpenFileWatcher {
  /** null while paused (BS-35) — the entry and its references stay. */
  watcher: FSWatcher | null;
  refCount: number;
  projectSlug: string;
  relativePath: string;
  /** Absent for an entry recorded during a relocation window (not resolved yet). */
  absolutePath?: string;
  projectRoot?: string;
}

interface HarnessWatcher {
  /** null while paused (BS-35). */
  watcher: FSWatcher | null;
  refCount: number;
  /** Absent for an entry recorded during a relocation window. */
  resolvedRoot?: string;
  scope: HarnessScope;
  projectSlug?: string;
}

interface HarnessRef {
  scope: HarnessScope;
  projectSlug?: string;
}

/**
 * A write Hammoc made itself. Every watcher that sees the path (an open-file
 * watcher and a harness watcher can both cover `CLAUDE.md`) swallows its own echo
 * of it once — one watcher's echo must not use up another's.
 */
interface LocalWrite {
  at: number;
  /** The browser that saved: it alone is spared; other viewers are told. */
  originSocketId: string;
  echoedTo: Set<object>;
}

/** Resolves a project slug to its root, or null when it is not a project (any more). */
export type ProjectRootResolver = (projectSlug: string) => Promise<string | null>;

/** Prefix of the rooms that receive `file:external-change` — one room per open file. */
export const FILE_WATCH_ROOM_PREFIX = 'file:';

/**
 * Room for one file open in an editor. Keyed by the client's own slug and path
 * spelling, so the event it gets back matches its open-file record exactly.
 */
export function fileWatchRoom(projectSlug: string, relativePath: string): string {
  return `${FILE_WATCH_ROOM_PREFIX}${projectSlug}:${relativePath}`;
}

/** A path in the form the filesystem compares — NTFS compares names case-insensitively. */
function comparable(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(a: string, b: string): boolean {
  return comparable(a) === comparable(b);
}

/** Directories where we never recurse — mirrors fileSystemService.SKIP_DIRS. */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.next', '.cache', '__pycache__', 'dist', '.turbo',
]);

/**
 * The first-level entries of a harness root (`~/.claude`, `<project>/.claude`) the
 * harness services read — folders are watched below, files as themselves. Anything else
 * there is the engine's own data (transcripts, file history, worktree checkouts, …) that
 * no harness screen shows: walking it held the filesystem pool for seconds and turned every
 * turn's transcript append into an event (SR-C v2 #1·#2).
 */
const HARNESS_ROOT_ENTRIES = new Set([
  'commands', 'skills', 'agents', 'output-styles', 'plugins', 'local-disabled',
  'settings.json', 'settings.local.json', 'hooks.disabled.json', 'mcp.disabled.json', '.mcp.json', 'CLAUDE.md',
]);

/** The user-scope entry of the local-only backups (`harnessPaths.getLocalBackupRoot`). */
const LOCAL_BACKUP_ENTRY = 'local-disabled';

/** Whether a path inside a harness root (POSIX, relative to it) is one the harness reads. */
function isHarnessPath(rel: string): boolean {
  const segments = rel.split('/');
  return HARNESS_ROOT_ENTRIES.has(segments[0]) && !segments.some((seg) => SKIP_DIRS.has(seg));
}

/**
 * The project-root files a project harness watcher reports besides `.claude/`, keyed by
 * their path relative to the project root, with the path the event carries. They sit
 * outside `.claude/`, so each gets its own discriminated form the client matches on —
 * `../` keeps `<project>/CLAUDE.md` apart from `<project>/.claude/CLAUDE.md`, a string no
 * harness API path can ever be:
 *  - `.mcp.json` (Story 28.3) — the one exception, reported as plain `.mcp.json`;
 *  - `CLAUDE.md` (Story 29.1) and `.gitignore` (Story 30.1 — the share-scope store
 *    reloads everything on it);
 *  - `.bmad-core/core-config.yaml` (Story 31.1) and `.hammoc/context-builder.json`
 *    (Story 31.2) — the external-change → STALE_WRITE reload/overwrite flows;
 *  - `.hammoc/settings.json`, `.hammoc/session-permissions.json` (Story 62.2) — a hand
 *    edit of a protected file tells an open screen to re-read and show the notice.
 */
const PROJECT_SIBLING_FILES = new Map<string, string>([
  ['.mcp.json', '.mcp.json'],
  ['CLAUDE.md', '../CLAUDE.md'],
  ['.gitignore', '../.gitignore'],
  ['.bmad-core/core-config.yaml', '../.bmad-core/core-config.yaml'],
  ['.hammoc/context-builder.json', '../.hammoc/context-builder.json'],
  ['.hammoc/settings.json', '../.hammoc/settings.json'],
  ['.hammoc/session-permissions.json', '../.hammoc/session-permissions.json'],
]);

/** Folders on the way to a sibling file — watched (non-recursively) so a folder created later is seen (SR-C v2 #9). */
const PROJECT_SIBLING_DIRS = new Set(
  [...PROJECT_SIBLING_FILES.keys()].filter((rel) => rel.includes('/')).map((rel) => rel.split('/')[0]),
);

/** The user-scope event path of the engine's config file `~/.claude.json` (user/local MCP servers, SR-C v2 #8). */
export const ENGINE_CONFIG_EVENT_PATH = '../.claude.json';

/**
 * The event paths the harness reads as files: the first-level files of a harness root, the
 * project sibling files and the engine config. A folder appearing or vanishing in one of these
 * places changes what the harness reads there ("not a file" ↔ a file or nothing), so it is
 * reported like a change of that file. A folder anywhere else (`commands/sub`) is not — the
 * `add`/`unlink` of the files inside it already are (RU-12.1.1 v2 #34).
 */
const FILE_SLOT_EVENT_PATHS = new Set<string>([
  'settings.json', 'settings.local.json', 'hooks.disabled.json', 'mcp.disabled.json', '.mcp.json', 'CLAUDE.md',
  ...PROJECT_SIBLING_FILES.values(),
  ENGINE_CONFIG_EVENT_PATH,
]);

/** `target` relative to `root`, POSIX — null when it is outside `root`. */
function relativeInside(root: string, target: string): string | null {
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.replace(/\\/g, '/');
}

function harnessKey(ref: HarnessRef): string {
  return ref.scope === 'user'
    ? 'harness:user'
    : `harness:project:${ref.projectSlug ?? ''}`;
}

function harnessRoom(ref: HarnessRef): string {
  return harnessKey(ref);
}

class FileWatcherService {
  /** room (see {@link fileWatchRoom}) → watcher of that one open file */
  private fileWatchers = new Map<string, OpenFileWatcher>();
  private harnessWatchers = new Map<string, HarnessWatcher>();
  /** absolute path → the last local write (see {@link noteLocalWrite}) */
  private pendingLocalWrites = new Map<string, LocalWrite>();
  /** BS-35: project slug keys whose watchers are paused, and the user-scope harness flag. */
  private pausedProjects = new Set<string>();
  private userHarnessPaused = false;

  /** Events arriving within this window after a local write are treated as our own echo. */
  private static readonly SELF_WRITE_WINDOW_MS = 1500;

  private isProjectPaused(projectSlug: string | undefined): boolean {
    return projectSlug !== undefined && this.pausedProjects.has(projectSlugKey(projectSlug));
  }

  private isHarnessPaused(ref: HarnessRef): boolean {
    return ref.scope === 'user' ? this.userHarnessPaused : this.isProjectPaused(ref.projectSlug);
  }

  /**
   * The local write this watcher's event echoes, if any — consumed for this watcher
   * only. Null means the event is a real external change.
   */
  private takeLocalEcho(absolutePath: string, watcherToken: object): LocalWrite | null {
    const write = this.pendingLocalWrites.get(absolutePath);
    if (!write || Date.now() - write.at >= FileWatcherService.SELF_WRITE_WINDOW_MS) return null;
    if (write.echoedTo.has(watcherToken)) return null;
    write.echoedTo.add(watcherToken);
    return write;
  }

  /**
   * Start (or increment the ref count of) the watcher for one file an editor has open.
   *
   * Only the chain from the project root down to that file is watched — one
   * directory read and one handle per level. The ancestors keep the semantics the
   * whole-project watcher had for this file: a deleted and re-created file or
   * containing directory is picked up again on every platform, and a symlinked
   * directory on the way is not followed out of the project. It replaced a
   * whole-project watcher that every project-room join started: building it walked
   * the entire tree and held libuv's filesystem pool for seconds (17k entries on
   * this repo), so the project and session lists requested on the same project
   * entry queued behind it.
   */
  ensureFileWatcher(projectSlug: string, relativePath: string, absolutePath: string, projectRoot: string): void {
    const room = fileWatchRoom(projectSlug, relativePath);
    const existing = this.fileWatchers.get(room);
    if (existing) {
      existing.refCount++;
      return;
    }
    const entry: OpenFileWatcher = { watcher: null, refCount: 1, projectSlug, relativePath, absolutePath, projectRoot };
    this.fileWatchers.set(room, entry);
    // A watch that resolved its path just before a relocation paused the project
    // must not open a watcher on a folder about to move.
    if (!this.isProjectPaused(projectSlug)) entry.watcher = this.openFileWatcher(room, entry);
  }

  /**
   * BS-35: record an open file's room membership without resolving its path or
   * watching anything — the relocation window's `file:watch`. Resume (failure) or
   * the window's end (new slug) opens it; an old-slug entry dies with its last ref.
   */
  recordFileWatch(projectSlug: string, relativePath: string): void {
    const room = fileWatchRoom(projectSlug, relativePath);
    const existing = this.fileWatchers.get(room);
    if (existing) {
      existing.refCount++;
      return;
    }
    this.fileWatchers.set(room, { watcher: null, refCount: 1, projectSlug, relativePath });
  }

  private openFileWatcher(room: string, entry: OpenFileWatcher): FSWatcher | null {
    const { projectSlug, relativePath, absolutePath, projectRoot } = entry;
    if (absolutePath === undefined || projectRoot === undefined) return null;
    const root = comparable(projectRoot);
    const file = comparable(absolutePath);
    const watcher = chokidar.watch(projectRoot, {
      ignoreInitial: true,
      // Everything off the root → file chain is ignored, so the traversal is
      // linear in the file's depth, never a walk of the tree.
      ignored: (target: string): boolean => {
        const t = comparable(target);
        return t !== root && t !== file && !file.startsWith(t + path.sep);
      },
      awaitWriteFinish: {
        stabilityThreshold: 200,
        pollInterval: 50,
      },
      persistent: true,
      followSymlinks: false,
    });

    const token = {};
    const emit = (type: 'modified' | 'deleted') =>
      (changedPath: string, stats?: { mtime?: Date }) => {
        try {
          if (!samePath(changedPath, absolutePath)) return;
          const echo = this.takeLocalEcho(absolutePath, token);

          const payload = {
            projectSlug,
            path: relativePath,
            type,
            mtime: stats?.mtime ? stats.mtime.toISOString() : undefined,
          };

          try {
            // Hammoc's own save is news to every other browser with the file open.
            const target = getIO().to(room);
            (echo ? target.except(echo.originSocketId) : target).emit('file:external-change', payload);
          } catch {
            // Socket.io not initialized yet — drop the event silently.
          }
        } catch (err) {
          log.warn(`failed to emit file:external-change for ${room}: ${String(err)}`);
        }
      };

    // A file deleted and then re-created (branch switch, `git stash pop`, a
    // generator) comes back as `add`: for the editor it is a new version on disk.
    watcher.on('add', emit('modified'));
    watcher.on('change', emit('modified'));
    watcher.on('unlink', emit('deleted'));
    watcher.on('error', (err) => {
      log.warn(`chokidar watcher error (${room}): ${String(err)}`);
    });

    return watcher;
  }

  /**
   * Decrement the ref count of an open-file watcher (keyed by its room) and close
   * it when the last editor lets go. No grace period: rebuilding one is a directory
   * read per path level, nothing worth keeping a watcher alive for.
   */
  releaseFileWatcher(room: string): void {
    const existing = this.fileWatchers.get(room);
    if (!existing) return;
    existing.refCount--;
    if (existing.refCount > 0) return;
    existing.watcher?.close().catch(() => { /* best-effort */ });
    this.fileWatchers.delete(room);
  }

  /**
   * Start (or increment the ref count of) a harness watcher for the given scope.
   * - `scope='user'`     → ~/.claude (via `getUserHarnessRoot()`)
   * - `scope='project'`  → <project>/.claude (via `getProjectHarnessRoot()`)
   *
   * Idempotent + reference-counted so concurrent subscribers share one chokidar.
   * Harness watchers report `add` as its own `'created'` type (required by
   * HarnessExternalChangeEvent); the open-file watcher reports it as `'modified'`.
   *
   * The entry is recorded before the root is resolved, so an unsubscribe that
   * arrives while it resolves releases that entry instead of finding nothing and
   * leaving a watcher with a reference no socket holds.
   */
  async ensureHarnessWatcher(ref: HarnessRef): Promise<void> {
    const key = harnessKey(ref);
    const existing = this.harnessWatchers.get(key);
    if (existing) {
      existing.refCount++;
      return;
    }
    // BS-35: while the scope is paused, record the subscription without resolving
    // the root (it may name a folder that is moving); resume opens it.
    const entry: HarnessWatcher = { watcher: null, refCount: 1, scope: ref.scope, projectSlug: ref.projectSlug };
    this.harnessWatchers.set(key, entry);
    if (this.isHarnessPaused(ref)) return;

    let resolvedRoot: string;
    try {
      resolvedRoot = ref.scope === 'user'
        ? getUserHarnessRoot()
        : await getProjectHarnessRoot(ref.projectSlug ?? '');
    } catch (err) {
      log.warn(`failed to resolve harness root for ${key}: ${String(err)}`);
      // No watcher to keep: the next subscribe retries from scratch.
      if (this.harnessWatchers.get(key) === entry) this.harnessWatchers.delete(key);
      return;
    }
    // The root resolved asynchronously: every subscriber may have released the
    // entry meanwhile, or a relocation may have paused (and a resume opened) it.
    if (this.harnessWatchers.get(key) !== entry || entry.watcher || this.isHarnessPaused(ref)) return;
    entry.resolvedRoot = resolvedRoot;
    entry.watcher = this.openHarnessWatcher(ref, resolvedRoot);
    log.info(`started harness watcher for ${key} at ${resolvedRoot}`);
  }

  private openHarnessWatcher(ref: HarnessRef, resolvedRoot: string): FSWatcher {
    const key = harnessKey(ref);

    // `eventPath` names a changed file the way the client matches it, or null for a file
    // no harness screen reads; `ignored` keeps chokidar from walking anything else.
    let watchTargets: string[];
    let eventPath: (absolutePath: string) => string | null;
    let ignored: (target: string) => boolean;
    if (ref.scope === 'project') {
      // The project root itself, filtered down to `.claude/` and the sibling files' chains:
      // a sibling folder (or `.claude/`) created after the watcher started is picked up like
      // any other — each sibling file watched by its own path under a missing folder was
      // seen for only the first such folder to appear (SR-C v2 #9).
      const projectRoot = path.dirname(resolvedRoot);
      watchTargets = [projectRoot];
      eventPath = (absolutePath) => {
        const rel = relativeInside(projectRoot, absolutePath);
        if (rel === null) return null;
        const sibling = PROJECT_SIBLING_FILES.get(rel);
        if (sibling) return sibling;
        if (!rel.startsWith('.claude/')) return null;
        const inner = rel.slice('.claude/'.length);
        return isHarnessPath(inner) ? inner : null;
      };
      ignored = (target) => {
        const rel = relativeInside(projectRoot, target);
        if (rel === null || rel === '' || rel === '.claude') return false;
        if (PROJECT_SIBLING_DIRS.has(rel) || PROJECT_SIBLING_FILES.has(rel)) return false;
        if (rel.startsWith('.claude/')) return !isHarnessPath(rel.slice('.claude/'.length));
        return true;
      };
    } else {
      // `~/.claude.json` holds the user- and local-scope MCP servers (RU-10.1.2 #3·#7) and
      // sits beside `~/.claude` (SR-C v2 #8). Its folder (the user's home) is watched,
      // filtered down to that one name, the way the project scope watches its root for the
      // sibling files: chokidar does not follow a path watched as a file of its own turning
      // into a folder and back (RU-12.1.1 v2 #34 verify28 — the folder's removal was never
      // reported, and on Linux nothing after the file's deletion was).
      const engineConfig = getEngineConfigPath();
      const engineDir = path.dirname(engineConfig);
      // The local-only backups stay at `<home>/.claude/local-disabled` when CLAUDE_CONFIG_DIR
      // moves the root (RU-09.1.2 v2 verify34 new-A): then they are watched apart, through the
      // home folder filtered down to them, and reported under the name the client matches.
      const backupRoot = getLocalBackupRoot();
      const backupApart = !samePath(path.dirname(backupRoot), resolvedRoot);
      const backupHome = path.dirname(backupRoot);
      const backupBase = path.dirname(backupHome);
      const backupRel = (target: string): string | null => {
        if (!backupApart) return null;
        const inner = relativeInside(backupRoot, target);
        return inner === null ? null : inner === '' ? LOCAL_BACKUP_ENTRY : `${LOCAL_BACKUP_ENTRY}/${inner}`;
      };
      // Under the moved root a `local-disabled` folder is not the backups any more.
      const inRoot = (rel: string): boolean => isHarnessPath(rel) && !(backupApart && rel.split('/')[0] === LOCAL_BACKUP_ENTRY);
      eventPath = (absolutePath) => {
        if (samePath(absolutePath, engineConfig)) return ENGINE_CONFIG_EVENT_PATH;
        const backup = backupRel(absolutePath);
        if (backup !== null) return isHarnessPath(backup) ? backup : null;
        const rel = relativeInside(resolvedRoot, absolutePath);
        return rel && inRoot(rel) ? rel : null;
      };
      ignored = (target) => {
        if (samePath(target, engineConfig) || samePath(target, engineDir)) return false;
        if (backupApart && (samePath(target, backupBase) || samePath(target, backupHome))) return false;
        const backup = backupRel(target);
        if (backup !== null) return !isHarnessPath(backup);
        const rel = relativeInside(resolvedRoot, target);
        if (rel !== null) return rel !== '' && !inRoot(rel);
        // Anything else in the home folder is not the harness's — never walked.
        return true;
      };
      // A target another one reaches (each folder between them let through) is not watched
      // again — a second watch over the same entries would report each change twice, the
      // second past the self-write echo the first used up (`~/.claude` in the home folder).
      const candidates = backupApart ? [engineDir, resolvedRoot, backupBase] : [engineDir, resolvedRoot];
      const reachedFrom = (from: string, target: string): boolean => {
        const rel = relativeInside(from, target);
        if (!rel) return false;
        for (let dir = target; !samePath(dir, from); dir = path.dirname(dir)) {
          if (ignored(dir)) return false;
        }
        return true;
      };
      watchTargets = candidates.filter((target, i) =>
        !candidates.some((other, j) => (j < i && samePath(other, target)) || reachedFrom(other, target)));
    }

    const watcher = chokidar.watch(watchTargets, {
      ignoreInitial: true,
      ignored,
      awaitWriteFinish: {
        stabilityThreshold: 200,
        pollInterval: 50,
      },
      persistent: true,
      followSymlinks: false,
    });

    const token = {};
    // `folder`: a directory event — reported only where the harness reads a file, without the
    // folder's own mtime (there is no file version there to compare against).
    const emit = (type: HarnessExternalChangeEvent['type'], folder = false) =>
      (absolutePath: string, stats?: { mtime?: Date }) => {
        try {
          const rel = eventPath(absolutePath);
          if (rel === null || (folder && !FILE_SLOT_EVENT_PATHS.has(rel))) return;
          if (folder) stats = undefined;
          const echo = this.takeLocalEcho(absolutePath, token);

          const payload: HarnessExternalChangeEvent = {
            scope: ref.scope,
            projectSlug: ref.projectSlug,
            path: rel,
            type,
            mtime: type !== 'deleted' && stats?.mtime ? stats.mtime.toISOString() : undefined,
          };

          try {
            const target = getIO().to(harnessRoom(ref));
            (echo ? target.except(echo.originSocketId) : target).emit('harness:external-change', payload);
          } catch {
            // Socket.io not initialized yet — drop silently.
          }
        } catch (err) {
          log.warn(`failed to emit harness:external-change for ${key}: ${String(err)}`);
        }
      };

    watcher.on('add', emit('created'));
    watcher.on('change', emit('modified'));
    watcher.on('unlink', emit('deleted'));
    // A folder in a file's place reads as "not a file"; its removal leaves nothing there.
    watcher.on('addDir', emit('modified', true));
    watcher.on('unlinkDir', emit('deleted', true));
    watcher.on('error', (err) => {
      log.warn(`chokidar harness watcher error (${key}): ${String(err)}`);
    });

    return watcher;
  }

  /** Decrement the harness watcher ref count, closing when it reaches zero. */
  releaseHarnessWatcher(ref: HarnessRef): void {
    const key = harnessKey(ref);
    const existing = this.harnessWatchers.get(key);
    if (!existing) return;
    existing.refCount--;
    if (existing.refCount <= 0) {
      existing.watcher?.close().catch(() => { /* best-effort */ });
      this.harnessWatchers.delete(key);
      log.info(`stopped harness watcher for ${key}`);
    }
  }

  // ── Story BS-35: relocation pause / resume ──

  /**
   * Close the actual watchers of these projects (open files and project harness)
   * and, with `userHarness`, the user-scope harness watcher — which watches
   * ~/.claude/local-disabled, including the project folder the move renames. Entries and their
   * reference counts stay, so resume can re-open exactly what is still wanted.
   */
  pauseProjects(projectSlugs: string[], opts: { userHarness: boolean }): void {
    for (const slug of projectSlugs) this.pausedProjects.add(projectSlugKey(slug));
    if (opts.userHarness) this.userHarnessPaused = true;
    for (const entry of this.fileWatchers.values()) {
      if (entry.watcher && this.isProjectPaused(entry.projectSlug)) {
        entry.watcher.close().catch(() => { /* best-effort */ });
        entry.watcher = null;
      }
    }
    for (const entry of this.harnessWatchers.values()) {
      if (entry.watcher && this.isHarnessPaused(entry)) {
        entry.watcher.close().catch(() => { /* best-effort */ });
        entry.watcher = null;
      }
    }
  }

  /**
   * Re-open every still-referenced watcher of these projects (and the user-scope
   * harness with `userHarness`). Roots are resolved afresh — after a move the
   * recorded paths are stale, and entries recorded during the window have none.
   * An entry whose project no longer resolves stays dormant and goes away with
   * its last reference.
   */
  async resumeProjects(
    projectSlugs: string[],
    opts: { userHarness: boolean; resolveRoot: ProjectRootResolver },
  ): Promise<void> {
    const keys = new Set(projectSlugs.map(projectSlugKey));
    for (const key of keys) this.pausedProjects.delete(key);
    if (opts.userHarness) this.userHarnessPaused = false;

    const roots = new Map<string, string | null>();
    const rootOf = async (slug: string): Promise<string | null> => {
      const key = projectSlugKey(slug);
      if (!roots.has(key)) roots.set(key, await opts.resolveRoot(slug).catch(() => null));
      return roots.get(key) ?? null;
    };

    // Re-scanned until nothing new turns up: a `file:watch` / `harness:subscribe`
    // recorded (window still open) while this awaits a root is in no earlier snapshot.
    const tried = new Set<OpenFileWatcher | HarnessWatcher>();
    const nextFile = (): [string, OpenFileWatcher] | undefined =>
      [...this.fileWatchers].find(([, e]) => !e.watcher && !tried.has(e) && keys.has(projectSlugKey(e.projectSlug)));
    const nextHarness = (): [string, HarnessWatcher] | undefined =>
      [...this.harnessWatchers].find(([, e]) =>
        !e.watcher && !tried.has(e) && (e.scope === 'user' ? opts.userHarness : keys.has(projectSlugKey(e.projectSlug ?? ''))));

    for (;;) {
      const file = nextFile();
      if (file) {
        const [room, entry] = file;
        tried.add(entry);
        const root = await rootOf(entry.projectSlug);
        if (!root) continue;
        const absolutePath = path.resolve(root, entry.relativePath);
        const rel = path.relative(root, absolutePath);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
        // Re-checked after the await: released or re-armed meanwhile.
        if (this.fileWatchers.get(room) !== entry || entry.watcher || this.isProjectPaused(entry.projectSlug)) continue;
        entry.projectRoot = root;
        entry.absolutePath = absolutePath;
        entry.watcher = this.openFileWatcher(room, entry);
        continue;
      }
      const harness = nextHarness();
      if (!harness) break;
      const [key, entry] = harness;
      tried.add(entry);
      let resolvedRoot: string;
      try {
        resolvedRoot = entry.scope === 'user' ? getUserHarnessRoot() : await getProjectHarnessRoot(entry.projectSlug ?? '');
      } catch {
        continue;
      }
      if (this.harnessWatchers.get(key) !== entry || entry.watcher || this.isHarnessPaused(entry)) continue;
      entry.resolvedRoot = resolvedRoot;
      entry.watcher = this.openHarnessWatcher({ scope: entry.scope, projectSlug: entry.projectSlug }, resolvedRoot);
    }
  }

  /**
   * End a pause WITHOUT re-opening anything — the old slug after a successful move:
   * its entries wait, dormant, for their sockets to leave.
   */
  forgetPausedProjects(projectSlugs: string[]): void {
    for (const slug of projectSlugs) this.pausedProjects.delete(projectSlugKey(slug));
  }

  /** Visible for testing: is a live watcher open for this room / harness key? */
  isWatching(roomOrHarnessKey: string): boolean {
    return Boolean(this.fileWatchers.get(roomOrHarnessKey)?.watcher ?? this.harnessWatchers.get(roomOrHarnessKey)?.watcher);
  }

  /** Visible for testing: reference count of a room / harness key (0 = no entry). */
  refCountOf(roomOrHarnessKey: string): number {
    return this.fileWatchers.get(roomOrHarnessKey)?.refCount ?? this.harnessWatchers.get(roomOrHarnessKey)?.refCount ?? 0;
  }

  /**
   * Mark an absolute path as just-written by a browser: each watcher covering it keeps
   * its next event from that socket only — other viewers of the file still hear about
   * the change. The browser is `originSocketId`, or else the running REST request's
   * (SR-C v2 #3). A write no browser made is news to every viewer: nothing is held
   * back, and an earlier browser's mark on the path stops sparing that browser too.
   */
  noteLocalWrite(absolutePath: string, originSocketId: string | undefined = currentOriginSocketId()): void {
    if (!originSocketId) {
      this.pendingLocalWrites.delete(absolutePath);
      return;
    }
    this.pendingLocalWrites.set(absolutePath, { at: Date.now(), originSocketId, echoedTo: new Set() });
    // Opportunistic pruning — keep the map bounded without a timer.
    if (this.pendingLocalWrites.size > 64) {
      const now = Date.now();
      for (const [p, { at: ts }] of this.pendingLocalWrites.entries()) {
        if (now - ts > FileWatcherService.SELF_WRITE_WINDOW_MS * 2) {
          this.pendingLocalWrites.delete(p);
        }
      }
    }
  }

  /** Close every active watcher. Called on server shutdown. */
  async shutdown(): Promise<void> {
    const closers = [
      ...Array.from(this.fileWatchers.values()).map(({ watcher }) =>
        watcher?.close().catch(() => { /* best-effort */ })
      ),
      ...Array.from(this.harnessWatchers.values()).map(({ watcher }) =>
        watcher?.close().catch(() => { /* best-effort */ })
      ),
    ];
    this.fileWatchers.clear();
    this.harnessWatchers.clear();
    this.pendingLocalWrites.clear();
    this.pausedProjects.clear();
    this.userHarnessPaused = false;
    await Promise.all(closers);
  }
}

export const fileWatcherService = new FileWatcherService();
