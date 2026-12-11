/**
 * RU-09.1.1 v2 — project core: registration, the `.hammoc` state files, the guarded baseline's
 * failure directions, full delete self-protection, unread ordering, the index backfill.
 * Real temp project + temp `~/.hammoc` + temp Claude projects root (getClaudeProjectsDir spied).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import { existsSync } from 'fs';
import os from 'os';
import path from 'path';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execSync: vi.fn(actual.execSync) };
});

import { execFileSync, execSync } from 'child_process';
import { PROJECT_SELF_PROTECTED, PROJECT_SETTINGS_UNREADABLE, projectService } from '../projectService.js';
import { guardedBaselineService, EXTERNAL_CHANGE_STALE } from '../guardedBaselineService.js';
import { relocationGate } from '../projectRelocationGate.js';
import { SessionService } from '../sessionService.js';
import { claudeEnginePath, encodeClaudeProjectSlug } from '../../utils/claudeProjectSlug.js';
import { localBackupDir, resolveMethodologyArchiveRoot, resolveProjectRoot } from '../../utils/harnessPaths.js';
import { relocateSlugRecordOwner, slugRecordHolder } from '../../utils/slugRecordAside.js';
import { preferencesService } from '../preferencesService.js';
import { contextBuilderService } from '../contextBuilderService.js';
import { createDefaultContextBuilderManifest, type UserPreferences } from '@hammoc/shared';

let tmpHome: string;
let claudeRoot: string;
let project: string;
let slug: string;
let prevHome: string | undefined;

const settingsFile = () => path.join(project, '.hammoc', 'settings.json');
const projectDir = () => path.join(claudeRoot, slug);
const realReadFile = fs.readFile.bind(fs);
const realWriteFile = fs.writeFile.bind(fs);

async function handEdit(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await realWriteFile(file, JSON.stringify(value, null, 2), 'utf-8');
}

async function writeIndex(value: unknown): Promise<void> {
  await fs.mkdir(projectDir(), { recursive: true });
  await realWriteFile(path.join(projectDir(), 'sessions-index.json'), JSON.stringify(value), 'utf-8');
}

/** fs.readFile failing with `code` for files matching `match` while `failing()` is true. */
function failReads(match: (p: string) => boolean, code: string, failing: () => boolean = () => true) {
  return vi.spyOn(fs, 'readFile').mockImplementation((async (p: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
    if (typeof p === 'string' && match(p) && failing()) throw Object.assign(new Error(code), { code });
    return (realReadFile as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
  }) as typeof fs.readFile);
}

beforeEach(async () => {
  tmpHome = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'ru0911-home-'));
  claudeRoot = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'ru0911-claude-'));
  project = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'ru0911-proj-'));
  prevHome = process.env.HAMMOC_HOME_OVERRIDE;
  process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
  vi.spyOn(projectService, 'getClaudeProjectsDir').mockReturnValue(claudeRoot);
  slug = encodeClaudeProjectSlug(project);
  await writeIndex({ originalPath: project, entries: [] });
  relocationGate.resetForTests();
});

afterEach(async () => {
  vi.restoreAllMocks();
  relocationGate.resetForTests();
  if (prevHome === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = prevHome;
  for (const dir of [tmpHome, claudeRoot, project]) await fs.rm(dir, { recursive: true, force: true });
});

describe('#1 registering a folder runs nothing in it', () => {
  it('creates the project without spawning the Claude CLI', async () => {
    const fresh = path.join(project, 'new-project');
    vi.mocked(execSync).mockClear();
    const { project: created } = await projectService.createProject({ path: fresh, methodology: 'none' });
    expect(created.originalPath).toBe(fresh);
    expect(execSync).not.toHaveBeenCalled();
  });
});

/**
 * A folder that refuses a new child with ENOENT although it exists (Linux procfs). Node's
 * recursive mkdir there retries "parent, then child" forever and never settles — modelled as
 * a promise that never settles; a plain mkdir fails at once with ENOENT, as procfs does.
 */
function procfsLike(root: string) {
  const realMkdir = fs.mkdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
  return vi.spyOn(fs, 'mkdir').mockImplementation((async (p: Parameters<typeof fs.mkdir>[0], opts?: unknown) => {
    const target = path.resolve(String(p));
    if (target.startsWith(root + path.sep)) {
      if (typeof opts === 'object' && opts !== null && (opts as { recursive?: boolean }).recursive) {
        return new Promise(() => {});
      }
      throw Object.assign(new Error(`ENOENT: no such file or directory, mkdir '${target}'`), { code: 'ENOENT' });
    }
    return realMkdir(p, opts);
  }) as typeof fs.mkdir);
}

function settleWithin<T>(promise: Promise<T>, ms = 3000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`did not settle within ${ms} ms`)), ms)),
  ]);
}

describe('#26 · new-A a folder that cannot hold a subfolder is refused, never looped on', () => {
  let proc: string;
  beforeEach(async () => {
    proc = path.join(project, 'proc');
    await fs.mkdir(proc);
  });

  it('#26 a new path under it answers INVALID_PATH instead of never settling', async () => {
    procfsLike(proc);
    await expect(
      settleWithin(projectService.createProject({ path: path.join(proc, 'hammoc-nope', 'x'), methodology: 'none' })),
    ).rejects.toMatchObject({ code: 'INVALID_PATH', pathRejection: { code: 'PATH_NOT_CREATABLE' } });
  });

  it.each(['none', 'bmad'] as const)('new-A the existing folder itself is refused before registration (methodology %s)', async (methodology) => {
    procfsLike(proc);
    await expect(settleWithin(projectService.createProject({ path: proc, methodology }))).rejects.toMatchObject({
      code: 'INVALID_PATH',
    });
    await expect(fs.stat(path.join(claudeRoot, encodeClaudeProjectSlug(proc)))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('new-A an already registered such folder: its .hammoc writes and methodology install fail fast and free the lock', async () => {
    const procSlug = encodeClaudeProjectSlug(proc);
    await fs.mkdir(path.join(claudeRoot, procSlug), { recursive: true });
    await realWriteFile(path.join(claudeRoot, procSlug, 'sessions-index.json'), JSON.stringify({ originalPath: proc, entries: [] }), 'utf-8');
    procfsLike(proc);

    const failure = (p: Promise<unknown>) => settleWithin(p).then(() => 'resolved', (err: Error) => err.message);
    expect(await failure(projectService.updateSessionPin(procSlug, 's1', true))).toMatch(/ENOENT/);
    expect(await failure(projectService.installMethodologyForProject(procSlug, 'bmad'))).not.toMatch(/did not settle|resolved/);
    // The methodology lock is free again: the next holder of it runs.
    await expect(settleWithin(projectService.deleteProject(procSlug, false))).resolves.not.toBeNull();
  });

  it('a read-only existing folder still registers (a permission refusal is not "cannot hold a subfolder")', async () => {
    const readOnly = path.join(project, 'ro');
    await fs.mkdir(readOnly);
    const realMkdir = fs.mkdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    vi.spyOn(fs, 'mkdir').mockImplementation((async (p: Parameters<typeof fs.mkdir>[0], opts?: unknown) => {
      if (path.resolve(String(p)).startsWith(readOnly + path.sep)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return realMkdir(p, opts);
    }) as typeof fs.mkdir);
    const { project: created } = await projectService.createProject({ path: readOnly, methodology: 'none' });
    expect(created.originalPath).toBe(readOnly);
  });

  it.skipIf(process.platform !== 'linux')('real procfs: a new and an existing /proc path both answer INVALID_PATH', async () => {
    await expect(
      settleWithin(projectService.createProject({ path: `/proc/hammoc-nope-${process.pid}/x`, methodology: 'none' })),
    ).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(settleWithin(projectService.createProject({ path: '/proc/self', methodology: 'none' }))).rejects.toMatchObject({
      code: 'INVALID_PATH',
    });
  });
});

describe('#4 the .hammoc session meta files are replaced whole', () => {
  it('an interrupted write leaves the previous content readable', async () => {
    await projectService.updateSessionPin(slug, 's1', true);
    const pinned = path.join(project, '.hammoc', 'pinned-sessions.json');
    vi.spyOn(fs, 'writeFile').mockImplementation((async (p: Parameters<typeof fs.writeFile>[0], data: unknown, ...rest: unknown[]) => {
      if (typeof p === 'string' && path.resolve(p) === path.resolve(pinned)) {
        await realWriteFile(p, String(data).slice(0, 5), 'utf-8');
        throw new Error('crashed mid-write');
      }
      return (realWriteFile as (...a: unknown[]) => Promise<void>)(p, data, ...rest);
    }) as typeof fs.writeFile);
    await projectService.updateSessionPin(slug, 's2', true).catch(() => undefined);
    vi.mocked(fs.writeFile).mockRestore();
    await expect(projectService.readPinnedSessionsBySlug(slug)).resolves.toEqual(expect.arrayContaining(['s1']));
  });
});

describe('#5 slug collision with a project the index root does not name', () => {
  it('refuses a new path whose slug folder belongs to a CLI-only project (transcripts, no index)', async () => {
    const parent = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'ru0911-col-'));
    try {
      const a = path.join(parent, 'my_app');
      await fs.mkdir(a);
      const aDir = path.join(claudeRoot, encodeClaudeProjectSlug(a));
      await fs.mkdir(aDir, { recursive: true });
      await realWriteFile(path.join(aDir, 's1.jsonl'), `${JSON.stringify({ type: 'user', cwd: a })}\n`, 'utf-8');
      const b = path.join(parent, 'my-app');
      expect(encodeClaudeProjectSlug(b)).toBe(encodeClaudeProjectSlug(a));
      // RU-09.1.1 v2 #79: refused as a collision with the project it collides with, not as a format.
      const collision = { errorCode: 'PATH_SLUG_COLLISION', errorParams: { path: a, slug: path.basename(aDir) } };
      expect(await projectService.validatePath(b)).toMatchObject({ valid: false, ...collision });
      await fs.mkdir(b);
      expect(await projectService.validatePath(b)).toMatchObject({ valid: false, ...collision });
      await expect(projectService.createProject({ path: b, methodology: 'none' })).rejects.toMatchObject({
        code: 'INVALID_PATH',
        pathRejection: { code: 'PATH_SLUG_COLLISION', params: collision.errorParams },
      });
      await expect(fs.access(path.join(aDir, 'sessions-index.json'))).rejects.toThrow();
    } finally {
      await fs.rm(parent, { recursive: true, force: true });
    }
  });

  it('also sees a v1 index (path on the entries only)', async () => {
    const parent = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'ru0911-col-'));
    try {
      const a = path.join(parent, 'my_app');
      const aDir = path.join(claudeRoot, encodeClaudeProjectSlug(a));
      await fs.mkdir(aDir, { recursive: true });
      await realWriteFile(path.join(aDir, 'sessions-index.json'), JSON.stringify({ version: 1, entries: [{ sessionId: 's', projectPath: a }] }), 'utf-8');
      expect(await projectService.validatePath(path.join(parent, 'my-app'))).toMatchObject({ valid: false });
    } finally {
      await fs.rm(parent, { recursive: true, force: true });
    }
  });
});

describe('#6 full delete of a folder holding Hammoc data', () => {
  it('is refused before anything is removed', async () => {
    process.env.HAMMOC_HOME_OVERRIDE = project; // ~/.hammoc = <project>/.hammoc
    await fs.mkdir(path.join(project, '.hammoc'), { recursive: true });
    await expect(projectService.deleteProject(slug, true)).rejects.toMatchObject({ code: PROJECT_SELF_PROTECTED, protectedPath: path.join(project, '.hammoc') });
    await expect(fs.access(project)).resolves.toBeUndefined();
    await expect(fs.access(projectDir())).resolves.toBeUndefined();
  });

  it('a list-only delete still goes through', async () => {
    process.env.HAMMOC_HOME_OVERRIDE = project;
    expect(await projectService.deleteProject(slug, false)).toMatchObject({ projectFilesDeleted: false });
    await expect(fs.access(project)).resolves.toBeUndefined();
  });
});

describe('#30 the engines are closed before the record folder is removed', () => {
  it('a record the closing engine writes as it exits goes with the folder', async () => {
    const beforeRemove = vi.fn(async () => {
      // What a resident engine does on its way out: append to its conversation record.
      await realWriteFile(path.join(projectDir(), 'sess-1.jsonl'), '{"type":"last-prompt"}\n', 'utf-8');
    });
    expect(await projectService.deleteProject(slug, false, { beforeRemove })).not.toBeNull();
    expect(beforeRemove).toHaveBeenCalledTimes(1);
    await expect(fs.access(projectDir())).rejects.toThrow();
  });

  it('a delete that does not go ahead closes nothing', async () => {
    const beforeRemove = vi.fn(async () => undefined);
    expect(await projectService.deleteProject('no-such-slug', false, { beforeRemove })).toBeNull();
    process.env.HAMMOC_HOME_OVERRIDE = project;
    await fs.mkdir(path.join(project, '.hammoc'), { recursive: true });
    await expect(projectService.deleteProject(slug, true, { beforeRemove })).rejects.toMatchObject({ code: PROJECT_SELF_PROTECTED });
    expect(beforeRemove).not.toHaveBeenCalled();
  });
});

describe('#84 the record folder is removed in line with the session index writes', () => {
  const realRm = fs.rm.bind(fs);
  const sessionFile = () => path.join(projectDir(), 'sess-1.jsonl');
  const transcript = `${JSON.stringify({ type: 'user', cwd: project, message: { role: 'user', content: 'hello' } })}\n`;

  beforeEach(async () => {
    await realWriteFile(sessionFile(), transcript, 'utf-8');
  });

  /**
   * The folder removal as the disk does it: it fails with ENOTEMPTY when a file lands in the
   * folder while it is being emptied — here, an index temp file that is being written.
   */
  function removalThatAnIndexWriteBreaks(writing: () => boolean) {
    return vi.spyOn(fs, 'rm').mockImplementation((async (p: Parameters<typeof fs.rm>[0], opts?: Parameters<typeof fs.rm>[1]) => {
      if (p === projectDir() && writing()) {
        throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${p}'`), { code: 'ENOTEMPTY' });
      }
      return realRm(p, opts);
    }) as typeof fs.rm);
  }

  it('a turn-end index write in flight lands before the folder goes, and the delete succeeds', async () => {
    let writing = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inFlight = new Promise<void>((r) => { entered = r; });
    vi.spyOn(fs, 'writeFile').mockImplementation((async (p: Parameters<typeof fs.writeFile>[0], ...rest: unknown[]) => {
      if (typeof p === 'string' && p.startsWith(path.join(projectDir(), 'sessions-index.json.tmp.'))) {
        writing = true;
        entered();
        await gate;
        try {
          return await (realWriteFile as (...a: unknown[]) => Promise<void>)(p, ...rest);
        } finally {
          writing = false;
        }
      }
      return (realWriteFile as (...a: unknown[]) => Promise<void>)(p, ...rest);
    }) as typeof fs.writeFile);
    removalThatAnIndexWriteBreaks(() => writing);

    // The stopped turn's end: the index write it fires and does not await.
    const indexWrite = new SessionService({ claudeProjectsDir: claudeRoot }).updateSessionIndex(slug, 'sess-1');
    await inFlight;
    const deleting = projectService.deleteProject(slug, false);
    setTimeout(release, 30);

    await expect(deleting).resolves.not.toBeNull();
    await indexWrite;
    expect(existsSync(projectDir())).toBe(false);
  });

  it('an index write fired after the removal began does not bring the folder back', async () => {
    let fired: Promise<void> | undefined;
    vi.spyOn(fs, 'rm').mockImplementation((async (p: Parameters<typeof fs.rm>[0], opts?: Parameters<typeof fs.rm>[1]) => {
      if (p === projectDir() && !fired) {
        fired = new SessionService({ claudeProjectsDir: claudeRoot }).updateSessionIndex(slug, 'sess-1');
      }
      return realRm(p, opts);
    }) as typeof fs.rm);

    await expect(projectService.deleteProject(slug, false)).resolves.not.toBeNull();
    expect(fired).toBeDefined();
    await fired;
    expect(existsSync(projectDir())).toBe(false);
  });
});

describe('#8 a read error during adoption is not "no file"', () => {
  it('adopts nothing while the file is busy, then the real value', async () => {
    await handEdit(settingsFile(), { permissionModeOverride: 'plan' });
    let busy = true;
    failReads((p) => p.endsWith(`${path.sep}settings.json`) && p.includes('ru0911-proj-'), 'EBUSY', () => busy);
    expect(await guardedBaselineService.ensure(project)).toBe(false);
    expect(await guardedBaselineService.exists(project)).toBe(false);
    busy = false;
    expect(await guardedBaselineService.ensure(project)).toBe(true);
    expect((await guardedBaselineService.read(project, 'settings'))?.accepted).toEqual({ permissionModeOverride: 'plan' });
  });
});

describe('#9 answering a waiting change re-judges the file under the lock', () => {
  it('a value rewritten after the judgment refuses the answer and waits on its own', async () => {
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'plan' });
    await handEdit(settingsFile(), { permissionModeOverride: 'bypassPermissions' });
    expect((await projectService.getProjectSettingsWithEffective(slug)).externalChanges).toMatchObject({ permissionModeOverride: { value: 'bypassPermissions' } });
    const realEnsure = guardedBaselineService.ensure.bind(guardedBaselineService);
    let calls = 0;
    vi.spyOn(guardedBaselineService, 'ensure').mockImplementation(async (p) => {
      calls += 1;
      if (calls === 2) await handEdit(settingsFile(), { permissionModeOverride: 'default' });
      return realEnsure(p);
    });
    await expect(projectService.resolveProjectSettingsExternalChange(slug, 'accept', ['permissionModeOverride'], { permissionModeOverride: 'bypassPermissions' }))
      .rejects.toMatchObject({ code: EXTERNAL_CHANGE_STALE });
    vi.mocked(guardedBaselineService.ensure).mockRestore();
    expect(JSON.parse(await realReadFile(settingsFile(), 'utf-8'))).toMatchObject({ permissionModeOverride: 'default' });
    const after = await projectService.getProjectSettingsWithEffective(slug);
    expect(after.permissionModeOverride).toBe('plan');
    expect(after.externalChanges).toMatchObject({ permissionModeOverride: { value: 'default' } });
  });

  it('the same for a conversation\'s remembered mode', async () => {
    await projectService.updateSessionPermission(project, 's1', 'plan');
    const perms = path.join(project, '.hammoc', 'session-permissions.json');
    await handEdit(perms, { s1: 'bypassPermissions' });
    await projectService.getSessionPermissionExternalChange(slug, 's1');
    const realEnsure = guardedBaselineService.ensure.bind(guardedBaselineService);
    let calls = 0;
    vi.spyOn(guardedBaselineService, 'ensure').mockImplementation(async (p) => {
      calls += 1;
      if (calls === 2) await handEdit(perms, { s1: 'default' });
      return realEnsure(p);
    });
    await expect(projectService.resolveSessionPermissionExternalChange(slug, 's1', 'accept', 'bypassPermissions')).rejects.toMatchObject({ code: EXTERNAL_CHANGE_STALE });
    vi.mocked(guardedBaselineService.ensure).mockRestore();
    expect(await projectService.getSessionPermissionExternalChange(slug, 's1')).toMatchObject({ mode: 'plan', pending: { value: 'default' } });
  });
});

describe('#10 an unreadable settings file is neither saved over nor judged', () => {
  it('a save refuses instead of erasing the fields it could not read', async () => {
    await projectService.writeProjectSettings(project, { modelOverride: 'm1', pinned: true });
    let busy = true;
    failReads((p) => path.resolve(p) === path.resolve(settingsFile()), 'EBUSY', () => busy);
    await expect(projectService.updateProjectSettings(slug, { hidden: true })).rejects.toMatchObject({ code: PROJECT_SETTINGS_UNREADABLE });
    busy = false;
    expect(JSON.parse(await realReadFile(settingsFile(), 'utf-8'))).toMatchObject({ modelOverride: 'm1', pinned: true });
  });

  it('a reader keeps the accepted values and records no "removed" change', async () => {
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'plan' });
    let busy = true;
    failReads((p) => path.resolve(p) === path.resolve(settingsFile()), 'EBUSY', () => busy);
    expect(await projectService.getEffectivePermissionMode(project)).toBe('plan');
    busy = false;
    expect((await projectService.getProjectSettingsWithEffective(slug)).externalChanges).toBeUndefined();
  });
});

describe('#11 a project with transcripts but no index', () => {
  it('resolves for settings, pins, names and unread marks like the list shows it', async () => {
    await fs.rm(path.join(projectDir(), 'sessions-index.json'));
    await realWriteFile(path.join(projectDir(), 's1.jsonl'), `${JSON.stringify({ type: 'user', cwd: project })}\n`, 'utf-8');
    expect(await projectService.resolveProjectPath(slug)).toBe(project);
    await expect(projectService.getProjectSettingsWithEffective(slug)).resolves.toBeDefined();
    await projectService.updateProjectSettings(slug, { hidden: true });
    expect(await projectService.updateSessionPin(slug, 's1', true)).toBe(true);
    expect(await projectService.updateSessionName(slug, 's1', 'named')).toBe('named');
    expect(await projectService.setSessionUnread(slug, 's1', true)).toBe(true);
    expect(await projectService.readUnreadSessionsBySlug(slug)).toEqual(['s1']);
  });
});

describe('#12 concurrent read-modify-writes of the session meta files', () => {
  /** Both callers reach the read before either writes — unless a lock keeps the second out. */
  function readBarrier<K extends 'readPinnedSessions' | 'readSessionNames'>(method: K) {
    const real = (projectService[method] as (p: string) => Promise<unknown>).bind(projectService);
    let arrived = 0;
    let open!: () => void;
    const both = new Promise<void>((r) => { open = r; });
    vi.spyOn(projectService, method).mockImplementation((async (p: string) => {
      arrived += 1;
      if (arrived === 2) open();
      await Promise.race([both, new Promise((r) => setTimeout(r, 60))]);
      return real(p);
    }) as never);
  }

  it('two pins of different conversations both land', async () => {
    readBarrier('readPinnedSessions');
    await Promise.all([projectService.updateSessionPin(slug, 'a', true), projectService.updateSessionPin(slug, 'b', true)]);
    vi.mocked(projectService.readPinnedSessions).mockRestore();
    expect((await projectService.readPinnedSessionsBySlug(slug)).sort()).toEqual(['a', 'b']);
  });

  it('two names both land', async () => {
    readBarrier('readSessionNames');
    await Promise.all([projectService.updateSessionName(slug, 'a', 'A'), projectService.updateSessionName(slug, 'b', 'B')]);
    vi.mocked(projectService.readSessionNames).mockRestore();
    expect(await projectService.readSessionNamesBySlug(slug)).toEqual({ a: 'A', b: 'B' });
  });

  it('two dashboard origins in the same millisecond both land', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    await Promise.all([projectService.recordSessionOrigin(slug, 'a', 'x'), projectService.recordSessionOrigin(slug, 'b', 'y')]);
    vi.mocked(Date.now).mockRestore();
    expect(Object.keys(await projectService.readSessionOriginsBySlug(slug)).sort()).toEqual(['a', 'b']);
  });
});

describe('#16 no baseline adopted under a path that is being relocated', () => {
  it('ensure() answers false inside the window and adopts after it', async () => {
    await handEdit(settingsFile(), { permissionModeOverride: 'plan' });
    relocationGate.enter({ relocationId: 'r', slugs: [], paths: [project] });
    expect(await guardedBaselineService.ensure(project)).toBe(false);
    expect(await guardedBaselineService.exists(project)).toBe(false);
    relocationGate.exit('r');
    expect(await guardedBaselineService.ensure(project)).toBe(true);
  });
});

describe('#22 the index projectPath backfill is an index write like the others', () => {
  beforeEach(async () => {
    await writeIndex({ entries: [{ sessionId: 's1' }] });
    await realWriteFile(path.join(projectDir(), 's1.jsonl'), `${JSON.stringify({ type: 'user', cwd: project })}\n`, 'utf-8');
  });
  const indexText = () => realReadFile(path.join(projectDir(), 'sessions-index.json'), 'utf-8');

  it('waits for the index lock', async () => {
    let release!: () => void;
    const held = SessionService.runUnderIndexLock(slug, () => new Promise<void>((r) => { release = r; }));
    const resolving = projectService.resolveProjectPath(slug);
    await new Promise((r) => setTimeout(r, 40));
    expect(await indexText()).not.toContain('projectPath');
    release();
    await held;
    expect(await resolving).toBe(project);
    expect(await indexText()).toContain('projectPath');
  });

  it('writes nothing into a project that is being relocated', async () => {
    relocationGate.enter({ relocationId: 'r', slugs: [slug], paths: [project] });
    expect(await projectService.resolveProjectPath(slug)).toBe(project);
    expect(await indexText()).not.toContain('projectPath');
  });
});

describe('#25 unread on / off keep their call order', () => {
  it('a later "read" is not overtaken by an earlier "unread" whose path lookup is slower', async () => {
    const real = projectService.resolveProjectPath.bind(projectService);
    let first = true;
    vi.spyOn(projectService, 'resolveProjectPath').mockImplementation(async (s) => {
      if (first) {
        first = false;
        await new Promise((r) => setTimeout(r, 50));
      }
      return real(s);
    });
    const mark = projectService.setSessionUnread(slug, 's1', true);
    const clear = projectService.setSessionUnread(slug, 's1', false);
    await Promise.all([mark, clear]);
    expect(await projectService.readUnreadSessionsBySlug(slug)).toEqual([]);
  });
});

describe('#7 a guarded record that cannot be read or is broken runs on the narrower values', () => {
  const record = (target: string) => path.join(guardedBaselineService.dirFor(project), `${target}.json`);
  const broken = '{"version":1,"accepted":{"permissionModeOverride":"def';
  const globalPrefs = (prefs: Partial<UserPreferences>) =>
    vi.spyOn(preferencesService, 'getEffectivePreferences').mockResolvedValue(prefs as UserPreferences);

  it('a broken settings record keeps the narrower file values, lists nothing, and is left as it is', async () => {
    globalPrefs({ permissionMode: 'bypassPermissions', codexDefaultApprovalPolicy: 'never', codexDefaultSandboxPolicy: 'danger-full-access', hammocToolsDefault: { preset: 'all' } });
    await projectService.writeProjectSettings(project, {
      permissionModeOverride: 'default',
      codexApprovalPolicyOverride: 'untrusted',
      codexSandboxPolicyOverride: 'read-only',
      hammocToolsOverride: { preset: 'standard' },
    });
    await realWriteFile(record('settings'), broken, 'utf-8');
    const res = await projectService.getProjectSettingsWithEffective(slug);
    expect(res).toMatchObject({
      effectivePermissionMode: 'default',
      effectiveCodexApprovalPolicy: 'untrusted',
      effectiveCodexSandboxPolicy: 'read-only',
      guardedRecordUnreadable: true,
    });
    expect(res.effectiveHammocTools.preset).toBe('standard');
    expect(res.externalChanges).toBeUndefined();
    // RU-09.1.1 v2 #71: broken, not held by a move — the backup restore is the way back.
    expect(res.guardedRecordHeldByMove).toBeUndefined();
    expect(await projectService.getEffectivePermissionMode(project)).toBe('default');
    expect(await realReadFile(record('settings'), 'utf-8')).toBe(broken);
  });

  it('a record of another shape is broken too, not "nothing accepted"', async () => {
    globalPrefs({ permissionMode: 'bypassPermissions' });
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'plan' });
    await handEdit(record('settings'), { version: 1, accepted: [] });
    expect(await projectService.getEffectivePermissionMode(project)).toBe('plan');
  });

  it('a record that cannot be read narrows that read and writes nothing', async () => {
    globalPrefs({ permissionMode: 'bypassPermissions' });
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'default' });
    const before = await realReadFile(record('settings'), 'utf-8');
    await handEdit(settingsFile(), { permissionModeOverride: 'acceptEdits' });
    failReads((p) => path.resolve(p) === path.resolve(record('settings')), 'EACCES');
    expect(await projectService.getEffectivePermissionMode(project)).toBe('acceptEdits');
    vi.mocked(fs.readFile).mockRestore();
    expect(await realReadFile(record('settings'), 'utf-8')).toBe(before);
  });

  it('a file value wider than the global one is held to the global one', async () => {
    globalPrefs({ permissionMode: 'acceptEdits', codexDefaultApprovalPolicy: 'on-request', codexDefaultSandboxPolicy: 'workspace-write', hammocToolsDefault: { preset: 'standard' } });
    await projectService.writeProjectSettings(project, {
      permissionModeOverride: 'bypassPermissions',
      codexApprovalPolicyOverride: 'never',
      codexSandboxPolicyOverride: 'danger-full-access',
      engineFallback: true,
      hammocToolsOverride: { preset: 'all' },
    });
    await realWriteFile(record('settings'), broken, 'utf-8');
    const res = await projectService.getProjectSettingsWithEffective(slug);
    expect(res).toMatchObject({ effectivePermissionMode: 'acceptEdits', effectiveCodexApprovalPolicy: 'on-request', effectiveCodexSandboxPolicy: 'workspace-write' });
    expect(res.engineFallback).toBeUndefined();
    expect(res.effectiveHammocTools.preset).toBe('standard');
  });

  it('remembered conversation modes take the narrower of theirs and the project default', async () => {
    globalPrefs({ permissionMode: 'acceptEdits' });
    await projectService.updateSessionPermission(project, 's1', 'plan');
    await projectService.updateSessionPermission(project, 's2', 'bypassPermissions');
    await realWriteFile(record('session-permissions'), '{"version":1,"acc', 'utf-8');
    expect(await projectService.readSessionPermissions(project)).toEqual({ s1: 'plan', s2: 'acceptEdits' });
    expect(await projectService.getSessionPermissionExternalChange(slug, 's1')).toEqual({ mode: 'plan', pending: null, recordUnreadable: true });
    expect(await realReadFile(record('session-permissions'), 'utf-8')).toBe('{"version":1,"acc');
  });

  // RU-09.1.1 v2 #71: a record an unfinished move holds is told apart from a broken one, on every read that says so.
  it('#71 a record held by an unfinished move is said to be held, in the settings, conversation modes and context builder alike', async () => {
    globalPrefs({ permissionMode: 'acceptEdits' });
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'plan' });
    await projectService.updateSessionPermission(project, 's1', 'plan');
    expect(await guardedBaselineService.ensure(project)).toBe(true);
    for (const target of ['settings', 'session-permissions', 'context-builder']) await realWriteFile(record(target), '{"version":1,"acc', 'utf-8');
    vi.spyOn(guardedBaselineService, 'heldByMove').mockResolvedValue(true);
    expect(await projectService.getProjectSettingsWithEffective(slug)).toMatchObject({ guardedRecordUnreadable: true, guardedRecordHeldByMove: true });
    expect(await projectService.getSessionPermissionExternalChange(slug, 's1')).toEqual({ mode: 'plan', pending: null, recordUnreadable: true, recordHeldByMove: true });
    expect(await contextBuilderService.readManifest(slug)).toMatchObject({ guardedRecordUnreadable: true, guardedRecordHeldByMove: true });
  });

  it('a broken context-builder record runs nothing, says so, and is not written over', async () => {
    expect(await guardedBaselineService.ensure(project)).toBe(true);
    await realWriteFile(record('context-builder'), '{"version":1,"accepted":{"enab', 'utf-8');
    await handEdit(path.join(project, '.hammoc', 'context-builder.json'), { version: 1, enabled: true, files: ['README.md'] });
    const res = await contextBuilderService.readManifest(slug);
    expect(res.guardedRecordUnreadable).toBe(true);
    expect(res.guardedRecordHeldByMove).toBeUndefined();
    expect(res.manifest.enabled).toBe(false);
    expect(res.externalChange).toBeUndefined();
    expect(await realReadFile(record('context-builder'), 'utf-8')).toBe('{"version":1,"accepted":{"enab');
  });

  it('verify2: the Claude session-start runner reads a record the server calls broken as broken too, and runs nothing', async () => {
    await realWriteFile(path.join(project, 'README.md'), 'HELLO-README', 'utf-8');
    expect(await guardedBaselineService.ensure(project)).toBe(true);
    const runner = await contextBuilderService.ensureRunner();
    const run = () => execFileSync(process.execPath, [runner, project], { cwd: project, encoding: 'utf-8' });
    const accepted = { ...createDefaultContextBuilderManifest(), enabled: true, files: ['README.md'] };
    await handEdit(record('context-builder'), { version: 1, accepted, pending: null });
    expect(run()).toContain('HELLO-README');
    for (const shape of [{ version: 2, accepted, pending: null }, { version: 1, accepted, pending: 'x' }]) {
      await handEdit(record('context-builder'), shape);
      expect(await guardedBaselineService.read(project, 'context-builder')).toBeNull();
      expect(run()).toBe('');
    }
  });

  it('verify2: a permission change judged on the narrowed values is saved, not refused as "changed meanwhile"', async () => {
    await preferencesService.writePreferences({ permissionMode: 'acceptEdits' });
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'bypassPermissions', codexSandboxPolicyOverride: 'danger-full-access' });
    await realWriteFile(record('settings'), broken, 'utf-8');
    const judged = await projectService.getProjectPermissionValues(slug);
    expect(judged.effectivePermissionMode).toBe('acceptEdits');
    await projectService.updateProjectSettings(slug, { permissionModeOverride: 'plan' }, { expectPermissionValues: judged });
    expect(JSON.parse(await realReadFile(settingsFile(), 'utf-8')).permissionModeOverride).toBe('plan');
    expect(await projectService.getEffectivePermissionMode(project)).toBe('plan');
    expect(await realReadFile(record('settings'), 'utf-8')).toBe(broken);
  });
});

describe('#33 a baseline left by an unregistered project is not another path\'s of the same slug', () => {
  let parent: string;
  let x: string;
  let y: string;
  const globalPrefs = (prefs: Partial<UserPreferences>) =>
    vi.spyOn(preferencesService, 'getEffectivePreferences').mockResolvedValue(prefs as UserPreferences);
  const guardedRoot = () => path.dirname(guardedBaselineService.dirFor(project));

  beforeEach(async () => {
    parent = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'ru0911-33-'));
    x = path.join(parent, 'my_app');
    y = path.join(parent, 'my-app');
    expect(encodeClaudeProjectSlug(y)).toBe(encodeClaudeProjectSlug(x));
  });

  afterEach(async () => {
    await fs.rm(parent, { recursive: true, force: true });
  });

  /** X registered, `values` accepted through a Hammoc save, then unregistered (files kept). */
  async function unregisteredX(values: Parameters<typeof projectService.writeProjectSettings>[1]): Promise<void> {
    const { project: created } = await projectService.createProject({ path: x, methodology: 'none' });
    await projectService.writeProjectSettings(x, values);
    expect(await projectService.deleteProject(created.projectSlug, false)).toMatchObject({ projectFilesDeleted: false });
    expect(await guardedBaselineService.exists(x)).toBe(true);
  }

  it('a new project at the other spelling runs on its own values, lists no change, and X\'s record is kept aside', async () => {
    globalPrefs({ permissionMode: 'acceptEdits', codexDefaultApprovalPolicy: 'on-request', codexDefaultSandboxPolicy: 'workspace-write' });
    await unregisteredX({ permissionModeOverride: 'bypassPermissions', codexSandboxPolicyOverride: 'danger-full-access' });
    const { project: created } = await projectService.createProject({ path: y, methodology: 'none' });

    expect(await projectService.getEffectivePermissionMode(y)).toBe('acceptEdits');
    expect((await projectService.getEffectiveCodexDefaults(y)).sandboxPolicy).toBe('workspace-write');
    const res = await projectService.getProjectSettingsWithEffective(created.projectSlug);
    expect(res).toMatchObject({ effectivePermissionMode: 'acceptEdits', effectiveCodexSandboxPolicy: 'workspace-write' });
    expect(res.externalChanges).toBeUndefined();

    // The folder is now Y's; X's accepted values are kept, not deleted, under a name no slug has.
    const owner = JSON.parse(await realReadFile(path.join(guardedBaselineService.dirFor(y), 'owner.json'), 'utf-8'));
    expect(path.resolve(owner.path)).toBe(claudeEnginePath(y));
    const aside = (await fs.readdir(guardedRoot())).filter((n) => n.startsWith('.orphan-'));
    expect(aside).toHaveLength(1);
    const kept = JSON.parse(await realReadFile(path.join(guardedRoot(), aside[0], 'settings.json'), 'utf-8'));
    expect(kept.accepted).toMatchObject({ permissionModeOverride: 'bypassPermissions', codexSandboxPolicyOverride: 'danger-full-access' });
  });

  it('X\'s accepted context-builder command does not run in Y — neither the Codex run nor the shared runner', async () => {
    const { project: created } = await projectService.createProject({ path: x, methodology: 'none' });
    const command = `node -e "require('fs').writeFileSync('MARKER-33.txt', 'ran'); console.log('ran')"`;
    await contextBuilderService.writeManifest(created.projectSlug, {
      ...createDefaultContextBuilderManifest(),
      enabled: true,
      customCommands: [{ command, acknowledged: true }],
    });
    // Sanity: in X itself the accepted command runs.
    expect(await contextBuilderService.runSessionStartScript(x)).toContain('ran');
    await fs.rm(path.join(x, 'MARKER-33.txt'));
    expect(await projectService.deleteProject(created.projectSlug, false)).not.toBeNull();
    await fs.mkdir(y);

    // The Claude SessionStart runner started outside Hammoc (no server read of Y first).
    const runner = await contextBuilderService.ensureRunner();
    expect(execFileSync(process.execPath, [runner, y], { cwd: y, encoding: 'utf-8' })).toBe('');
    await expect(fs.access(path.join(y, 'MARKER-33.txt'))).rejects.toThrow();
    // A new Codex thread in Y.
    await projectService.createProject({ path: y, methodology: 'none' });
    expect(await contextBuilderService.runSessionStartScript(y)).toBeNull();
    await expect(fs.access(path.join(y, 'MARKER-33.txt'))).rejects.toThrow();
  }, 30_000);

  it('the same path registered again still keeps its protection (Story 62.2 decision 9)', async () => {
    globalPrefs({ permissionMode: 'bypassPermissions' });
    await unregisteredX({ permissionModeOverride: 'default' });
    await handEdit(path.join(x, '.hammoc', 'settings.json'), { permissionModeOverride: 'bypassPermissions' });
    await projectService.createProject({ path: x, methodology: 'none' });
    expect(await projectService.getEffectivePermissionMode(x)).toBe('default');
    expect((await fs.readdir(guardedRoot())).some((n) => n.startsWith('.orphan-'))).toBe(false);
  });

  it('"delete the files too" of Y leaves X\'s folder of the same slug where it is', async () => {
    await unregisteredX({ permissionModeOverride: 'plan' });
    await fs.mkdir(y);
    await guardedBaselineService.remove(y);
    expect(JSON.parse(await realReadFile(path.join(guardedBaselineService.dirFor(x), 'settings.json'), 'utf-8')).accepted)
      .toEqual({ permissionModeOverride: 'plan' });
  });

  it('upgrade: a folder from before owner records is claimed by the first path that reads it, its values kept', async () => {
    globalPrefs({ permissionMode: 'bypassPermissions' });
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'plan' });
    const ownerFile = path.join(guardedBaselineService.dirFor(project), 'owner.json');
    await fs.rm(ownerFile, { force: true });
    expect(await projectService.getEffectivePermissionMode(project)).toBe('plan');
    expect(path.resolve(JSON.parse(await realReadFile(ownerFile, 'utf-8')).path)).toBe(claudeEnginePath(project));
  });

  it('an owner record that cannot be read runs on the narrower values and is left as it is', async () => {
    globalPrefs({ permissionMode: 'bypassPermissions' });
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'default' });
    const ownerFile = path.join(guardedBaselineService.dirFor(project), 'owner.json');
    await realWriteFile(ownerFile, '{"version":1,"pa', 'utf-8');
    await handEdit(settingsFile(), { permissionModeOverride: 'acceptEdits' });
    expect(await projectService.getEffectivePermissionMode(project)).toBe('acceptEdits');
    expect(await realReadFile(ownerFile, 'utf-8')).toBe('{"version":1,"pa');
    expect((await fs.readdir(guardedRoot())).some((n) => n.startsWith('.orphan-'))).toBe(false);
  });

  it('a folder moved here from another slug is the moved project\'s; a relocation rewrites its owner', async () => {
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'plan' });
    const moved = path.join(parent, 'moved-app');
    await fs.rename(project, moved);
    await fs.rename(guardedBaselineService.dirFor(project), guardedBaselineService.dirFor(moved));
    await guardedBaselineService.relocateOwner(project, moved);
    const owner = JSON.parse(await realReadFile(path.join(guardedBaselineService.dirFor(moved), 'owner.json'), 'utf-8'));
    expect(path.resolve(owner.path)).toBe(claudeEnginePath(moved));
    expect(await projectService.getEffectivePermissionMode(moved)).toBe('plan');
    await fs.rename(moved, project); // afterEach removes `project`
  });
});

describe('verify18 the same path takes back what it left at the slug; another path of the slug does not', () => {
  let parent: string;
  let harnessHome: string;
  let prevHarnessHome: string | undefined;
  let x: string;
  let y: string;
  const globalPrefs = (prefs: Partial<UserPreferences>) =>
    vi.spyOn(preferencesService, 'getEffectivePreferences').mockResolvedValue(prefs as UserPreferences);
  const guardedRoot = () => path.dirname(guardedBaselineService.dirFor(project));
  const archiveRoot = () => resolveMethodologyArchiveRoot(slug);
  const localBackups = () => localBackupDir(slug);
  const asidesIn = async (root: string) => (await fs.readdir(root).catch(() => [] as string[])).filter((n) => n.startsWith('.orphan-'));

  beforeEach(async () => {
    parent = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'ru0911-v18-'));
    harnessHome = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'ru0911-v18-claude-'));
    prevHarnessHome = process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = harnessHome;
    x = path.join(parent, 'my_app');
    y = path.join(parent, 'my-app');
    slug = encodeClaudeProjectSlug(x);
    expect(encodeClaudeProjectSlug(y)).toBe(slug);
  });

  afterEach(async () => {
    if (prevHarnessHome === undefined) delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    else process.env.HAMMOC_HARNESS_HOME_OVERRIDE = prevHarnessHome;
    for (const dir of [parent, harnessHome]) await fs.rm(dir, { recursive: true, force: true });
  });

  const register = async (p: string) => (await projectService.createProject({ path: p, methodology: 'none' })).project.projectSlug;
  const unregister = async () => expect(await projectService.deleteProject(slug, false)).toMatchObject({ projectFilesDeleted: false });

  it('new-A X registered again after Y held the slug judges its files against its own record', async () => {
    globalPrefs({ permissionMode: 'acceptEdits' });
    await register(x);
    await projectService.writeProjectSettings(x, { permissionModeOverride: 'plan' });
    await unregister();
    await register(y); // sets X's baseline aside, Y adopts its own
    await unregister();
    await handEdit(path.join(x, '.hammoc', 'settings.json'), { permissionModeOverride: 'bypassPermissions' });
    await register(x);

    expect(await projectService.getEffectivePermissionMode(x)).toBe('plan');
    const res = await projectService.getProjectSettingsWithEffective(slug);
    expect(res.externalChanges).toMatchObject({ permissionModeOverride: { value: 'bypassPermissions' } });
    const owner = JSON.parse(await realReadFile(path.join(guardedBaselineService.dirFor(x), 'owner.json'), 'utf-8'));
    expect(path.resolve(owner.path)).toBe(claudeEnginePath(x));
    // Only Y's folder is left aside now.
    expect(await asidesIn(guardedRoot())).toHaveLength(1);
  });

  it('new-A a full delete takes the folders set aside for that path with it', async () => {
    await register(x);
    await projectService.writeProjectSettings(x, { permissionModeOverride: 'plan' });
    await unregister();
    await register(y);
    expect(await asidesIn(guardedRoot())).toHaveLength(1);
    await guardedBaselineService.remove(x);
    expect(await asidesIn(guardedRoot())).toHaveLength(0);
    // Y's own folder is not X's to remove.
    expect(await guardedBaselineService.exists(y)).toBe(true);
  });

  it('#33 a methodology archive X kept is not restored into Y; X registered again restores it', async () => {
    await register(x);
    const archived = path.join(archiveRoot(), 'bmad', '.bmad-core', 'x-note.md');
    await handEdit(archived, { from: 'x' });
    await unregister();
    // Kept at the slug, marked as X's (verify19 new-A — a move still finds it there).
    expect(JSON.parse(await realReadFile(path.join(archiveRoot(), 'owner.json'), 'utf-8')).path).toBe(claudeEnginePath(x));
    expect(await asidesIn(path.dirname(archiveRoot()))).toHaveLength(0);

    await register(y);
    expect(await projectService.isMethodologyArchived(slug, 'bmad', y)).toBe(false);
    expect((await projectService.buildTransitionPreview(slug, 'bmad')).targetInArchive).toBe(false);
    // Y's transition sets X's archive aside first and installs its own.
    expect((await projectService.transitionMethodology(slug, 'bmad', undefined, [])).restoredFromArchive).toBe(false);
    await expect(fs.access(path.join(y, '.bmad-core', 'x-note.md'))).rejects.toThrow();
    expect(await asidesIn(path.dirname(archiveRoot()))).toHaveLength(1);
    await unregister();

    await register(x);
    expect((await projectService.buildTransitionPreview(slug, 'bmad')).targetInArchive).toBe(true);
    const result = await projectService.transitionMethodology(slug, 'bmad', undefined, []);
    expect(result.restoredFromArchive).toBe(true);
    expect(JSON.parse(await realReadFile(path.join(x, '.bmad-core', 'x-note.md'), 'utf-8'))).toEqual({ from: 'x' });
  }, 30_000);

  it('#33 a full delete removes the archive set aside for that path too', async () => {
    await register(x);
    await handEdit(path.join(archiveRoot(), 'bmad', '.bmad-core', 'x-note.md'), { from: 'x' });
    await unregister();
    await register(x);
    expect(await projectService.deleteProject(slug, true)).toMatchObject({ projectFilesDeleted: true, methodologyArchiveRemoved: true });
    expect(await asidesIn(path.dirname(archiveRoot()))).toHaveLength(0);
  });

  it('#33 turned-off local items X kept do not show up for Y; X registered again has them back', async () => {
    await register(x);
    const backup = path.join(localBackups(), 'hooks.disabled.json');
    await handEdit(backup, { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo x' }] }] } });
    await unregister();
    expect(existsSync(localBackups())).toBe(true);

    await register(y);
    expect(path.resolve(await resolveProjectRoot(slug))).toBe(path.resolve(y));
    expect(existsSync(localBackups())).toBe(false);
    await unregister();

    await register(x);
    expect(path.resolve(await resolveProjectRoot(slug))).toBe(path.resolve(x));
    expect(JSON.parse(await realReadFile(backup, 'utf-8')).hooks.SessionStart[0].hooks[0].command).toBe('echo x');
  });

  it('verify19 new-A another path of the slug that never used X\'s records leaves them X\'s when it is deleted', async () => {
    await register(x);
    await handEdit(path.join(archiveRoot(), 'bmad', '.bmad-core', 'x-note.md'), { from: 'x' });
    await handEdit(path.join(localBackups(), 'hooks.disabled.json'), { hooks: {} });
    await unregister();
    const ownerOf = async (dir: string) => path.resolve(JSON.parse(await realReadFile(path.join(dir, 'owner.json'), 'utf-8')).path);
    // Y's first read sets X's records aside (verify20 new-A), their owner record kept.
    const asideOwners = async (dir: string) =>
      Promise.all((await asidesIn(path.dirname(dir))).map((n) => ownerOf(path.join(path.dirname(dir), n))));

    await register(y);
    await unregister();
    for (const dir of [archiveRoot(), localBackups()]) expect(await asideOwners(dir)).toEqual([claudeEnginePath(x)]);
    await register(y);
    expect(await projectService.deleteProject(slug, true)).toMatchObject({ projectFilesDeleted: true });
    for (const dir of [archiveRoot(), localBackups()]) expect(await asideOwners(dir)).toEqual([claudeEnginePath(x)]);

    await register(x);
    expect(await projectService.isMethodologyArchived(slug, 'bmad', x)).toBe(true);
  });

  it('verify19 new-A a Hammoc move renames the owner — a same-slug spelling change included', async () => {
    await register(x);
    await handEdit(path.join(localBackups(), 'hooks.disabled.json'), { hooks: {} });
    await unregister();
    await fs.rename(x, y); // my_app → my-app: one slug, so the folder stays where it is
    // Without the relocation's rename the moved project could not tell it from another path's.
    expect(await slugRecordHolder(localBackups(), y)).toBe('other');
    await relocateSlugRecordOwner(localBackups(), x, y);
    expect(await slugRecordHolder(localBackups(), y)).toBe('mine');
  });
});
