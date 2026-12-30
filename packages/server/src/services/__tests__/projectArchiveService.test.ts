/**
 * ISSUE-195: project archive — packing a project (folder, Claude and Codex records, runner
 * records) into one file, removing the originals only after the archive reads back whole, and
 * restoring every file where it was. Real files in a temp folder; the project delete and the
 * engine-facing services are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const m = vi.hoisted(() => ({
  root: '',
  resolveProjectInfo: vi.fn(),
  scanProjects: vi.fn(),
  listProjectSessions: vi.fn(),
  liveRunCount: vi.fn(),
  deleteProjectWithRecords: vi.fn(),
  stopConversations: vi.fn(),
  closeTerminals: vi.fn(),
  broadcastListChange: vi.fn(),
  scheduleList: vi.fn(),
  activeStreams: vi.fn(),
}));

vi.mock('../projectService.js', () => ({
  projectService: { resolveProjectInfo: m.resolveProjectInfo, scanProjects: m.scanProjects },
}));
vi.mock('../sessionService.js', () => ({
  SessionService: { runUnderIndexLock: (_slug: string, fn: () => Promise<void>) => fn() },
  sessionService: {
    getProjectDir: (slug: string) => path.join(m.root, 'claude', 'projects', slug),
    listProjectSessions: m.listProjectSessions,
    locateCodexRollout: async (_id: string, cached?: string) => (cached && existsSync(cached) ? cached : null),
    claudeEngineFoldersOf: (id: string) => [path.join(m.root, 'claude', 'file-history', id), path.join(m.root, 'claude', 'session-env', id)],
  },
}));
vi.mock('../scriptRunnerHubService.js', () => ({ scriptRunnerHub: { liveRunCount: m.liveRunCount } }));
vi.mock('../promptScheduleService.js', () => ({ promptScheduleService: { list: m.scheduleList } }));
vi.mock('../ptyService.js', () => ({ ptyService: { closeProjectSessions: m.closeTerminals } }));
vi.mock('../projectRelocationGate.js', () => ({ relocationGate: { blocksProject: () => false, isUnfinishedSlug: () => false } }));
vi.mock('../projectAdminService.js', () => ({ deleteProjectWithRecords: m.deleteProjectWithRecords }));
vi.mock('../scriptRunner/paths.js', () => ({ getProjectDir: (slug: string) => path.join(m.root, 'runner', slug) }));
vi.mock('../../utils/hammocSelfRoots.js', () => ({ hammocSelfProtectedRoots: () => [], protectedRootWithin: async () => null }));
vi.mock('../../handlers/websocket.js', () => ({
  broadcastProjectListChange: m.broadcastListChange,
  getActiveStreamMetaByProject: m.activeStreams,
  stopProjectConversations: m.stopConversations,
}));

import {
  archiveProject,
  deleteArchive,
  listArchives,
  previewArchive,
  projectArchivesDir,
  resetProjectArchiveStateForTests,
  restoreArchive,
} from '../projectArchiveService.js';

const SLUG = 'D--work-old-app';
let projectPath: string;
let recordsDir: string;
let rollout: string;

async function write(file: string, content: string | Buffer, mtime?: Date): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
  if (mtime) await fs.utimes(file, mtime, mtime);
}

/** Every file under `dir` → its content (relative, `/`-separated). */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (d: string, rel: string) => {
    for (const n of await fs.readdir(d)) {
      const abs = path.join(d, n);
      const r = rel ? `${rel}/${n}` : n;
      const st = await fs.lstat(abs);
      if (st.isDirectory()) {
        out[`${r}/`] = '';
        await walk(abs, r);
      } else out[r] = (await fs.readFile(abs)).toString('base64');
    }
  };
  await walk(dir, '');
  return out;
}

/** What the real project delete removes, for these tests: the record folder, engine folders, runner records. */
function fakeDelete() {
  m.deleteProjectWithRecords.mockImplementation(async () => {
    await fs.rm(recordsDir, { recursive: true, force: true });
    await fs.rm(path.join(m.root, 'claude', 'file-history'), { recursive: true, force: true });
    await fs.rm(path.join(m.root, 'runner', SLUG), { recursive: true, force: true });
    return { ok: true, removed: {}, runnerRecords: 'deleted', stoppedTurns: 0, closedTerminals: 0, cancelledSchedules: 1 };
  });
}

beforeEach(async () => {
  m.root = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-archive-'));
  process.env.HAMMOC_HOME_OVERRIDE = path.join(m.root, 'home');
  projectPath = path.join(m.root, 'work', 'old-app');
  recordsDir = path.join(m.root, 'claude', 'projects', SLUG);
  rollout = path.join(m.root, 'codex', 'sessions', '2026', '12', '01', 'rollout-2026-12-01T10-00-00-cdx1.jsonl');

  const old = new Date('2026-11-02T03:04:05.678Z');
  await write(path.join(projectPath, 'README.md'), '# old app\n', old);
  await write(path.join(projectPath, 'src', 'main.rs'), 'fn main() {}\n');
  await write(path.join(projectPath, 'Cargo.toml'), '[package]\nname = "old"\n');
  await write(path.join(projectPath, 'docs', '설계노트.md'), '한글 파일 이름\n');
  await write(path.join(projectPath, 'bin.dat'), Buffer.from([0, 1, 2, 255, 254]));
  await fs.mkdir(path.join(projectPath, 'empty-dir'), { recursive: true });
  await write(path.join(projectPath, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  // Rebuildable — left out.
  await write(path.join(projectPath, 'target', 'debug', 'old.exe'), 'x'.repeat(5000));
  await write(path.join(projectPath, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');
  // Not rebuildable: a `target` with no Cargo.toml / pom.xml beside it stays.
  await write(path.join(projectPath, 'assets', 'target', 'keep.txt'), 'kept\n');

  await write(path.join(recordsDir, 'cl1.jsonl'), '{"type":"user"}\n');
  await write(path.join(recordsDir, 'sessions-index.json'), '{"entries":[]}\n');
  await write(path.join(m.root, 'claude', 'file-history', 'cl1', 'a.txt'), 'pre-edit copy\n');
  await write(rollout, '{"type":"session_meta"}\n');
  const runnerMtime = new Date('2026-10-10T10:10:10.000Z');
  await write(path.join(m.root, 'runner', SLUG, 'inst-1', 'meta.json'), '{"state":"paused"}\n', runnerMtime);

  m.resolveProjectInfo.mockResolvedValue({ projectSlug: SLUG, originalPath: projectPath });
  m.scanProjects.mockResolvedValue([{ projectSlug: SLUG, originalPath: projectPath }]);
  m.listProjectSessions.mockResolvedValue([
    { sessionId: 'cl1', codex: false },
    { sessionId: 'cdx1', codex: true, codexRolloutPath: rollout },
  ]);
  m.liveRunCount.mockReturnValue(0);
  m.stopConversations.mockResolvedValue({ stoppedTurns: 0, closedEngines: 0 });
  m.closeTerminals.mockResolvedValue(0);
  m.scheduleList.mockResolvedValue({ entries: [{ target: { projectSlug: SLUG } }, { target: { projectSlug: 'other' } }], maxActiveEntries: 10 });
  m.activeStreams.mockReturnValue([]);
  fakeDelete();
});

afterEach(async () => {
  resetProjectArchiveStateForTests();
  delete process.env.HAMMOC_HOME_OVERRIDE;
  vi.clearAllMocks();
  await fs.rm(m.root, { recursive: true, force: true });
});

describe('previewArchive', () => {
  it('counts what goes in and lists the rebuildable folders left out, changing nothing', async () => {
    const before = await snapshot(projectPath);
    const p = await previewArchive(SLUG);
    expect(p.projectPath).toBe(projectPath);
    expect(p.name).toBe('old-app');
    expect(p.excluded.map((x) => x.path).sort()).toEqual(['node_modules', 'target']);
    expect(p.excludedBytes).toBeGreaterThanOrEqual(5000);
    expect(p.projectFiles).toBe(7); // README, main.rs, Cargo.toml, 설계노트, bin.dat, .git/HEAD, assets/target/keep.txt
    expect(p.claudeSessions).toBe(1);
    expect(p.codexSessions).toBe(1);
    expect(p.recordBytes).toBeGreaterThan(0);
    expect(p.runnerRecordBytes).toBeGreaterThan(0);
    expect(p.activeSchedules).toBe(1);
    expect(p.blocked).toBeUndefined();
    expect(await snapshot(projectPath)).toEqual(before);
  });

  it('is blocked while a script run is live, and by a registered project inside the folder', async () => {
    m.liveRunCount.mockReturnValue(1);
    expect((await previewArchive(SLUG)).blocked).toEqual({ code: 'runner-active' });
    m.liveRunCount.mockReturnValue(0);
    const inner = path.join(projectPath, 'assets');
    m.scanProjects.mockResolvedValue([{ projectSlug: SLUG, originalPath: projectPath }, { projectSlug: 'inner', originalPath: inner }]);
    expect((await previewArchive(SLUG)).blocked).toEqual({ code: 'nested-project', path: inner });
  });
});

describe('archiveProject → restoreArchive', () => {
  it('packs everything, removes the originals, and a restore puts every file back as it was', async () => {
    const projectBefore = await snapshot(projectPath);
    const recordsBefore = await snapshot(recordsDir);
    const readmeMtime = (await fs.stat(path.join(projectPath, 'README.md'))).mtimeMs;
    const runnerMeta = path.join(m.root, 'runner', SLUG, 'inst-1', 'meta.json');
    const runnerMtime = (await fs.stat(runnerMeta)).mtimeMs;

    const res = await archiveProject(SLUG, new Date('2026-12-28T12:00:00'));
    expect(m.stopConversations).toHaveBeenCalledWith(SLUG);
    expect(m.deleteProjectWithRecords).toHaveBeenCalledWith(SLUG, false, { keepCodexThreads: true });
    expect(res.cancelledSchedules).toBe(1);
    expect(res.left).toBeUndefined();
    expect(res.archive.archiveId).toBe('20261228-120000-old-app');
    expect(res.archive.claudeSessions).toBe(1);
    expect(res.archive.codexSessions).toBe(1);
    expect(res.archive.archiveBytes).toBeGreaterThan(0);

    // The originals are gone; the archive is listed.
    expect(existsSync(projectPath)).toBe(false);
    expect(existsSync(rollout)).toBe(false);
    expect(existsSync(recordsDir)).toBe(false);
    const listed = await listArchives();
    expect(listed.archiveDir).toBe(projectArchivesDir());
    expect(listed.archives.map((a) => a.archiveId)).toEqual(['20261228-120000-old-app']);

    const restored = await restoreArchive(res.archive.archiveId);
    expect(restored).toMatchObject({ projectSlug: SLUG, projectPath });
    expect(m.broadcastListChange).toHaveBeenCalledWith(SLUG, 'created');

    // Every archived file is back with its content; the rebuildable folders are not.
    const projectAfter = await snapshot(projectPath);
    const expectedProject = Object.fromEntries(
      Object.entries(projectBefore).filter(([k]) => !k.startsWith('target') && !k.startsWith('node_modules')),
    );
    expect(projectAfter).toEqual(expectedProject);
    expect(await snapshot(recordsDir)).toEqual(recordsBefore);
    expect(await fs.readFile(rollout, 'utf8')).toBe('{"type":"session_meta"}\n');
    expect(await fs.readFile(path.join(m.root, 'claude', 'file-history', 'cl1', 'a.txt'), 'utf8')).toBe('pre-edit copy\n');
    // Modification times come back (a paused runner run resumes by them).
    expect(Math.abs((await fs.stat(path.join(projectPath, 'README.md'))).mtimeMs - readmeMtime)).toBeLessThan(2);
    expect(Math.abs((await fs.stat(runnerMeta)).mtimeMs - runnerMtime)).toBeLessThan(2);
    // The archive is gone once restored.
    expect((await listArchives()).archives).toEqual([]);
  });

  it('keeps a link inside the project as a link: what it leads to is neither archived nor removed', async () => {
    const outside = path.join(m.root, 'shared-deps');
    await write(path.join(outside, 'big.bin'), 'y'.repeat(1000));
    const link = path.join(projectPath, 'deps');
    await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');

    const res = await archiveProject(SLUG);
    expect(existsSync(projectPath)).toBe(false);
    // The folder the link led to is untouched, and its file did not go into the archive.
    expect(await fs.readFile(path.join(outside, 'big.bin'), 'utf8')).toBe('y'.repeat(1000));
    expect(res.archive.originalBytes).toBeLessThan(1000);

    await restoreArchive(res.archive.archiveId);
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(path.join(link, 'big.bin'), 'utf8')).toBe('y'.repeat(1000));
  });

  it('refuses a restore when something is already where a file goes back, writing nothing', async () => {
    const res = await archiveProject(SLUG);
    await write(path.join(projectPath, 'new.txt'), 'someone made a new project here\n');
    await expect(restoreArchive(res.archive.archiveId)).rejects.toMatchObject({ code: 'target-exists', path: projectPath });
    expect(await snapshot(projectPath)).toEqual({ 'new.txt': Buffer.from('someone made a new project here\n').toString('base64') });
    expect(existsSync(recordsDir)).toBe(false);
    expect(existsSync(rollout)).toBe(false);
    expect((await listArchives()).archives).toHaveLength(1);
  });

  it('removes nothing when a file changes while the archive is being made', async () => {
    let calls = 0;
    m.listProjectSessions.mockImplementation(async () => {
      calls++;
      // The second listing (after the archive was written) finds a runner record grown.
      if (calls === 2) await fs.appendFile(path.join(m.root, 'runner', SLUG, 'inst-1', 'meta.json'), 'more\n');
      return [{ sessionId: 'cl1', codex: false }, { sessionId: 'cdx1', codex: true, codexRolloutPath: rollout }];
    });
    await expect(archiveProject(SLUG)).rejects.toMatchObject({ code: 'changed' });
    expect(m.deleteProjectWithRecords).not.toHaveBeenCalled();
    expect(existsSync(path.join(projectPath, 'README.md'))).toBe(true);
    expect(existsSync(rollout)).toBe(true);
    expect((await listArchives()).archives).toEqual([]);
    expect(await fs.readdir(projectArchivesDir())).toEqual([]);
  });

  it('keeps everything when the project delete refuses, and drops the unused archive', async () => {
    m.deleteProjectWithRecords.mockResolvedValue({ ok: false, reason: 'runner-active' });
    await expect(archiveProject(SLUG)).rejects.toMatchObject({ code: 'runner-active' });
    expect(existsSync(path.join(projectPath, 'README.md'))).toBe(true);
    expect(existsSync(recordsDir)).toBe(true);
    expect(existsSync(rollout)).toBe(true);
    expect(await fs.readdir(projectArchivesDir())).toEqual([]);
  });

  it('keeps the archive when the project delete throws part-way', async () => {
    m.deleteProjectWithRecords.mockImplementation(async () => {
      await fs.rm(recordsDir, { recursive: true, force: true });
      throw new Error('EBUSY');
    });
    await expect(archiveProject(SLUG)).rejects.toThrow('EBUSY');
    expect((await listArchives()).archives).toHaveLength(1);
  });

  it('refuses a project whose live run starts before the archive begins', async () => {
    m.liveRunCount.mockReturnValue(1);
    await expect(archiveProject(SLUG)).rejects.toMatchObject({ code: 'runner-active' });
    expect(m.stopConversations).not.toHaveBeenCalled();
  });
});

describe('deleteArchive', () => {
  it('removes the archive for good', async () => {
    const res = await archiveProject(SLUG);
    const out = await deleteArchive(res.archive.archiveId);
    expect(out.freedBytes).toBe(res.archive.archiveBytes);
    expect((await listArchives()).archives).toEqual([]);
    await expect(restoreArchive(res.archive.archiveId)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('answers not-found for an id that is not an archive name', async () => {
    await expect(deleteArchive('../escape')).rejects.toMatchObject({ code: 'not-found' });
  });
});
