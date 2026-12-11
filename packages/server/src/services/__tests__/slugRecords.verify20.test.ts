/**
 * RU-09.1.1 v2 verify20 new-A — the slug-named records (guarded baseline, methodology archive,
 * turned-off local items) follow one rule: the folder at a slug is the record of the path that
 * holds the slug now. Hammoc settles it when it first sees the path; a move is proven by the
 * bundled agent-repo-move's journal, never guessed; a path takes its own back by owner; a folder
 * Hammoc makes for a new project, or a relocation brings a project to, carries nothing on.
 *
 * Real tool, real services. Everything lives in the suite's sandbox home (vitest.setup.ts) —
 * the same home the relocation writes its journal to and the records are judged against.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createDefaultContextBuilderManifest, type RelocationRecord, type UserPreferences } from '@hammoc/shared';
import type { RelocationDeps } from '../projectRelocationService.js';

const home = os.homedir(); // the per-worker sandbox
process.env.CODEX_HOME = path.join(home, '.codex');
delete process.env.HAMMOC_HOME_OVERRIDE;
delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;

const { loadAgentRepoMove } = await import('../agentRepoMoveBundle.js');
const { projectService } = await import('../projectService.js');
const { harnessHookService } = await import('../harnessHookService.js');
const { guardedBaselineService } = await import('../guardedBaselineService.js');
const { preferencesService } = await import('../preferencesService.js');
const { contextBuilderService } = await import('../contextBuilderService.js');
const { getProjectRelocationService } = await import('../projectRelocationService.js');
const { relocationGate } = await import('../projectRelocationGate.js');
const { forgottenMoveSettlesIdle, resetForgottenMoveSettlesForTests } = await import('../../utils/slugRecordAside.js');
const { promptScheduleService } = await import('../promptScheduleService.js');
const { CheckpointStore } = await import('../scriptRunner/checkpointStore.js');
const { sharedScriptRunnerRegistry } = await import('../scriptRunner/scriptRunnerRegistry.js');
const { encodeClaudeProjectSlug } = await import('../../utils/claudeProjectSlug.js');
const { localBackupDir, localBackupRelativePath, localBackupWithheld, resolveMethodologyArchiveRoot } = await import('../../utils/harnessPaths.js');

let base: string;
let x: string; // …/my_app — the earlier project
let y: string; // …/my-app — another path of the same slug
let z: string; // where Y moves to
let slug: string;

const localHook = { type: 'command', command: 'echo from-x' };
const exists = (p: string) => fs.access(p).then(() => true, () => false);
const archived = (s: string) => path.join(resolveMethodologyArchiveRoot(s), 'bmad', '.bmad-core', 'x-note.md');

async function write(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf-8');
}

async function ownerOf(dir: string): Promise<{ path: string; superseded?: string }> {
  return JSON.parse(await fs.readFile(path.join(dir, 'owner.json'), 'utf-8'));
}

/** The folders under a record root (other than slug folders) whose live owner is `owner`. */
async function asidesOwnedBy(root: string, owner: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of await fs.readdir(root).catch(() => [] as string[])) {
    if (!name.startsWith('.orphan-')) continue;
    const o = await ownerOf(path.join(root, name)).catch(() => null);
    if (o && !o.superseded && path.resolve(o.path) === path.resolve(owner)) out.push(name);
  }
  return out;
}

async function disabledStopHooks(projectSlug: string): Promise<number> {
  return ((await harnessHookService.listCards(projectSlug)).cardsByEvent.Stop ?? []).filter((c) => c.disabledByBackup).length;
}

/**
 * X registered by Hammoc with all three records — accepted `bypassPermissions`, an archived
 * BMad file, a turned-off local Stop hook — then unregistered with its files kept.
 */
async function keptX(): Promise<void> {
  await keptAt(x);
}

/** The same at any path `p`. */
async function keptAt(p: string): Promise<void> {
  const s = encodeClaudeProjectSlug(p);
  await projectService.createProject({ path: p, methodology: 'none' });
  await write(path.join(p, '.gitignore'), '**/.claude/**/*.local.*\n');
  await write(path.join(p, '.claude', 'settings.local.json'), { hooks: { Stop: [{ hooks: [localHook] }] } });
  const list = await harnessHookService.listCards(s);
  const on = list.cardsByEvent.Stop[0];
  await harnessHookService.updateHook(on, { enabled: false, expectedMtime: on.mtime, expectedBackupMtime: list.backupMtimeByScope.local });
  await write(archived(s), { from: 'x' });
  await projectService.writeProjectSettings(p, { permissionModeOverride: 'bypassPermissions' });
  expect(await projectService.deleteProject(s, false)).toMatchObject({ projectFilesDeleted: false });
}

/** A project only the Claude CLI used: its transcripts' folder and index, nothing Hammoc read. */
async function cliOnly(p: string): Promise<void> {
  await fs.mkdir(p, { recursive: true });
  await write(path.join(projectService.getClaudeProjectsDir(), encodeClaudeProjectSlug(p), 'sessions-index.json'), { originalPath: p, entries: [] });
}

async function toolMove(from: string, to: string): Promise<void> {
  const tool = await loadAgentRepoMove();
  const plan = await tool.planMove({ from, to, home });
  expect(plan.blocked).toBe(false);
  await tool.applyMove(plan);
}

async function hammocMove(from: string, to: string): Promise<string> {
  const service = await getProjectRelocationService();
  const started = await service.apply(encodeClaudeProjectSlug(from), { to });
  expect(started).toMatchObject({ started: true });
  const run = await service.waitFor(started.relocationId!, 60_000);
  expect(run?.status).toBe('succeeded');
  return (run?.result as { journalId: string }).journalId;
}

async function hammocUndo(journalId: string): Promise<void> {
  const service = await getProjectRelocationService();
  const started = await service.undo(journalId);
  expect(started).toMatchObject({ started: true });
  expect((await service.waitFor(started.relocationId!, 60_000))?.status).toBe('succeeded');
}

/** Register `p` with a local Stop hook and turn it off — kept in `~/.claude/local-disabled/<slug>`. */
async function withTurnedOffHook(p: string): Promise<void> {
  await projectService.createProject({ path: p, methodology: 'none' });
  await write(path.join(p, '.gitignore'), '**/.claude/**/*.local.*\n');
  await write(path.join(p, '.claude', 'settings.local.json'), { hooks: { Stop: [{ hooks: [localHook] }] } });
  const list = await harnessHookService.listCards(encodeClaudeProjectSlug(p));
  const on = list.cardsByEvent.Stop[0];
  await harnessHookService.updateHook(on, { enabled: false, expectedMtime: on.mtime, expectedBackupMtime: list.backupMtimeByScope.local });
  expect(await disabledStopHooks(encodeClaudeProjectSlug(p))).toBe(1);
}

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'v20-')));
  x = path.join(base, 'repos', 'my_app');
  y = path.join(base, 'repos', 'my-app');
  z = path.join(base, 'moved', 'zed');
  await fs.mkdir(path.dirname(z), { recursive: true });
  slug = encodeClaudeProjectSlug(x);
  expect(encodeClaudeProjectSlug(y)).toBe(slug);
  vi.spyOn(preferencesService, 'getEffectivePreferences').mockResolvedValue({ permissionMode: 'acceptEdits' } as UserPreferences);
  relocationGate.resetForTests();
  resetForgottenMoveSettlesForTests();
});

afterEach(async () => {
  vi.restoreAllMocks();
  relocationGate.resetForTests();
  for (const p of [x, y, z]) {
    const s = encodeClaudeProjectSlug(p);
    for (const dir of [path.join(projectService.getClaudeProjectsDir(), s), guardedBaselineService.dirFor(p), resolveMethodologyArchiveRoot(s), localBackupDir(s)]) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
  for (const root of [path.dirname(guardedBaselineService.dirFor(x)), path.dirname(resolveMethodologyArchiveRoot(slug)), path.dirname(localBackupDir(slug))]) {
    for (const name of await fs.readdir(root).catch(() => [] as string[])) {
      if (name.startsWith('.orphan-')) await fs.rm(path.join(root, name), { recursive: true, force: true });
    }
  }
  await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('verify20 new-A — another path of the slug moving before it used what X left', () => {
  it('(6) creating Y sets X\'s records aside at once — a move plan made then carries none of them', async () => {
    await keptX();
    await projectService.createProject({ path: y, methodology: 'none' });

    for (const dir of [resolveMethodologyArchiveRoot(slug), localBackupDir(slug)]) {
      expect(await exists(dir)).toBe(false);
      expect(await asidesOwnedBy(path.dirname(dir), x)).toHaveLength(1);
    }
    const tool = await loadAgentRepoMove();
    const plan = await tool.planMove({ from: y, to: z, home });
    const carried = plan.ops.filter((o) => o.provider === 'hammoc' && /methodology-archive|local-disabled/.test(String(o.from ?? o.path ?? '')));
    expect(carried).toEqual([]);
  }, 60_000);

  it('(1) X\'s folder gone: Y moved by Hammoc arrives without X\'s archive or turned-off hook', async () => {
    await keptX();
    await fs.rm(x, { recursive: true, force: true });
    await projectService.createProject({ path: y, methodology: 'none' });
    await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);

    expect(await projectService.isMethodologyArchived(zSlug, 'bmad', z)).toBe(false);
    expect((await projectService.buildTransitionPreview(zSlug, 'bmad')).targetInArchive).toBe(false);
    expect(await disabledStopHooks(zSlug)).toBe(0);
    for (const root of [path.dirname(resolveMethodologyArchiveRoot(slug)), path.dirname(localBackupDir(slug))]) {
      expect(await asidesOwnedBy(root, x)).toHaveLength(1);
    }
  }, 60_000);

  it('(2) X\'s folder kept: X registered again after Y moved by Hammoc has its archive and hook back', async () => {
    await keptX();
    await projectService.createProject({ path: y, methodology: 'none' });
    await hammocMove(y, z);
    await projectService.createProject({ path: x, methodology: 'none' });

    expect(await projectService.isMethodologyArchived(slug, 'bmad', x)).toBe(true);
    expect((await projectService.buildTransitionPreview(slug, 'bmad')).targetInArchive).toBe(true);
    expect(await disabledStopHooks(slug)).toBe(1);
    expect(await projectService.getEffectivePermissionMode(x)).toBe('bypassPermissions');
  }, 60_000);

  it('(3b) a CLI-only Y Hammoc never read, moved by agent-repo-move: Z does not inherit X\'s records', async () => {
    await keptX();
    await fs.rm(x, { recursive: true, force: true });
    await cliOnly(y);
    await toolMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    await projectService.createProject({ path: z, methodology: 'none' });

    expect(await projectService.isMethodologyArchived(zSlug, 'bmad', z)).toBe(false);
    expect(await disabledStopHooks(zSlug)).toBe(0);
    expect(await projectService.getEffectivePermissionMode(z)).toBe('acceptEdits');
    for (const root of [path.dirname(resolveMethodologyArchiveRoot(slug)), path.dirname(localBackupDir(slug))]) {
      expect(await asidesOwnedBy(root, x)).toHaveLength(1);
    }
  }, 60_000);

  it('(3a) the same, X\'s folder kept: X registered again before Z is seen takes its records back from Z\'s slug', async () => {
    await keptX();
    await cliOnly(y);
    await toolMove(y, z);
    await projectService.createProject({ path: x, methodology: 'none' });

    expect(await projectService.isMethodologyArchived(slug, 'bmad', x)).toBe(true);
    expect(await disabledStopHooks(slug)).toBe(1);
    const zSlug = encodeClaudeProjectSlug(z);
    expect(await exists(resolveMethodologyArchiveRoot(zSlug))).toBe(false);
  }, 60_000);
});

describe('verify20 — moves are proven by the journal, never guessed', () => {
  it('(4) verify19 narrow branch: unregistered my_app moved to my-app by agent-repo-move keeps all three records', async () => {
    await keptX();
    await toolMove(x, y);
    await projectService.createProject({ path: y, methodology: 'none' });

    // The baseline goes on (no fresh adoption, nothing set aside) — the archive and the hook too.
    expect(await projectService.getEffectivePermissionMode(y)).toBe('bypassPermissions');
    expect(await asidesOwnedBy(path.dirname(guardedBaselineService.dirFor(y)), x)).toEqual([]);
    expect(path.resolve((await ownerOf(guardedBaselineService.dirFor(y))).path)).toBe(path.resolve(y));
    expect(await projectService.isMethodologyArchived(slug, 'bmad', y)).toBe(true);
    expect(await disabledStopHooks(slug)).toBe(1);
  }, 60_000);

  it('(5) a folder that only looks moved here (no journal) is not inherited, and the shared runner runs nothing', async () => {
    const old = path.join(base, 'old', 'app');
    const oldSlug = encodeClaudeProjectSlug(old);
    const { project: created } = await projectService.createProject({ path: old, methodology: 'none' });
    const command = `node -e "require('fs').writeFileSync('MARKER-V20.txt', 'ran')"`;
    await contextBuilderService.writeManifest(created.projectSlug, { ...createDefaultContextBuilderManifest(), enabled: true, customCommands: [{ command, acknowledged: true }] });
    await projectService.writeProjectSettings(old, { permissionModeOverride: 'bypassPermissions' });
    await write(archived(oldSlug), { from: 'old' });
    expect(await projectService.deleteProject(oldSlug, false)).toMatchObject({ projectFilesDeleted: false });
    // Renamed by hand to Z's slug — the owner names a path of another slug that is gone.
    await fs.mkdir(z, { recursive: true });
    const zSlug = encodeClaudeProjectSlug(z);
    await fs.rename(guardedBaselineService.dirFor(old), guardedBaselineService.dirFor(z));
    await fs.rename(resolveMethodologyArchiveRoot(oldSlug), resolveMethodologyArchiveRoot(zSlug));
    await fs.rm(old, { recursive: true, force: true });

    const runner = await contextBuilderService.ensureRunner();
    expect(execFileSync(process.execPath, [runner, z], { cwd: z, encoding: 'utf-8' })).toBe('');
    expect(await exists(path.join(z, 'MARKER-V20.txt'))).toBe(false);

    await projectService.createProject({ path: z, methodology: 'none' });
    expect(await projectService.getEffectivePermissionMode(z)).toBe('acceptEdits');
    expect(await projectService.isMethodologyArchived(zSlug, 'bmad', z)).toBe(false);
    expect(await asidesOwnedBy(path.dirname(guardedBaselineService.dirFor(z)), old)).toHaveLength(1);
    await fs.rm(path.join(projectService.getClaudeProjectsDir(), oldSlug), { recursive: true, force: true });
  }, 60_000);
});

describe('verify20 rule 5 — a folder that never held the earlier project carries nothing on', () => {
  it('(7) X\'s folder removed by hand, then created again by Hammoc: no baseline, archive or hook of the old X', async () => {
    await keptX();
    await fs.rm(x, { recursive: true, force: true });
    const { project: created } = await projectService.createProject({ path: x, methodology: 'none' });

    expect(await projectService.getEffectivePermissionMode(x)).toBe('acceptEdits');
    expect((await projectService.getProjectSettingsWithEffective(created.projectSlug)).externalChanges).toBeUndefined();
    expect(await projectService.isMethodologyArchived(slug, 'bmad', x)).toBe(false);
    expect(await disabledStopHooks(slug)).toBe(0);
    expect((await projectService.transitionMethodology(slug, 'bmad', undefined, [])).restoredFromArchive).toBe(false);
    await expect(fs.access(path.join(x, '.bmad-core', 'x-note.md'))).rejects.toThrow();
  }, 60_000);

  it('(8) a project relocated to a path does not take back the archive an earlier project there left', async () => {
    const zSlug = encodeClaudeProjectSlug(z);
    const left = path.join(path.dirname(resolveMethodologyArchiveRoot(zSlug)), `.orphan-${zSlug}-1`);
    await write(path.join(left, 'bmad', '.bmad-core', 'x-note.md'), { from: 'earlier-z' });
    await write(path.join(left, 'owner.json'), { version: 1, path: z });
    await projectService.createProject({ path: y, methodology: 'none' });
    await hammocMove(y, z);

    expect(await projectService.isMethodologyArchived(zSlug, 'bmad', z)).toBe(false);
    expect((await projectService.transitionMethodology(zSlug, 'bmad', undefined, [])).restoredFromArchive).toBe(false);
    expect((await ownerOf(left)).superseded).toBeDefined();
  }, 60_000);
});

describe('verify21 new-A — a relocation carries the moving project\'s own turned-off local items', () => {
  // The tool rewrites the paths inside the moved local-disabled folder, owner.json too: the
  // marking that follows a move must not take that folder for one an earlier project left.
  it('(11) moved by Hammoc to another slug, then undone: the turned-off hook follows both ways', async () => {
    await withTurnedOffHook(y);
    const zSlug = encodeClaudeProjectSlug(z);
    const journalId = await hammocMove(y, z);

    expect(await disabledStopHooks(zSlug)).toBe(1);
    expect(path.resolve((await ownerOf(localBackupDir(zSlug))).path)).toBe(path.resolve(z));
    expect((await ownerOf(localBackupDir(zSlug))).superseded).toBeUndefined();

    await hammocUndo(journalId);
    expect(await disabledStopHooks(slug)).toBe(1);
    const root = path.dirname(localBackupDir(slug));
    expect((await fs.readdir(root)).filter((n) => n.startsWith('.orphan-'))).toEqual([]);
  }, 60_000);

  it('(12) moved by Hammoc to another spelling of the same slug (my_app → my-app): the hook stays', async () => {
    await withTurnedOffHook(x);
    await hammocMove(x, y);

    expect(await disabledStopHooks(slug)).toBe(1);
    expect(path.resolve((await ownerOf(localBackupDir(slug))).path)).toBe(path.resolve(y));
  }, 60_000);

  it('(13) what an earlier project left at the destination\'s slug is still not carried on', async () => {
    const zSlug = encodeClaudeProjectSlug(z);
    const left = localBackupDir(zSlug);
    await write(path.join(left, 'settings.local.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo earlier-z' }] }] } });
    await write(path.join(left, 'owner.json'), { version: 1, path: z });
    await projectService.createProject({ path: y, methodology: 'none' }); // nothing turned off — no conflict
    await hammocMove(y, z);

    expect(await disabledStopHooks(zSlug)).toBe(0);
    const root = path.dirname(left);
    const asides = (await fs.readdir(root)).filter((n) => n.startsWith(`.orphan-${zSlug}-`));
    expect(asides).toHaveLength(1);
    expect((await ownerOf(path.join(root, asides[0]))).superseded).toBeDefined();
  }, 60_000);

  it('(14) set aside before a move that then fails: the destination path still takes it back', async () => {
    const { setAsideSlugRecordForArrival, reclaimSlugRecord } = await import('../../utils/slugRecordAside.js');
    const zSlug = encodeClaudeProjectSlug(z);
    const left = localBackupDir(zSlug);
    await write(path.join(left, 'settings.local.json'), { hooks: {} });
    await setAsideSlugRecordForArrival(left, z); // no owner yet — named for z, not marked
    expect(await exists(left)).toBe(false);
    expect(await reclaimSlugRecord(left, z)).toBe(true);
    expect(path.resolve((await ownerOf(left)).path)).toBe(path.resolve(z));
    expect((await ownerOf(left)).superseded).toBeUndefined();
  });
});

describe('verify20 — one judgment, one removal', () => {
  it('(9) an archive whose owner record is broken is neither restored nor set aside', async () => {
    const { project: created } = await projectService.createProject({ path: x, methodology: 'none' });
    await write(archived(slug), { from: 'x' });
    const ownerFile = path.join(resolveMethodologyArchiveRoot(slug), 'owner.json');
    await write(ownerFile, '{"version":1,"pa');

    expect(await projectService.isMethodologyArchived(slug, 'bmad', x)).toBe(false);
    await expect(projectService.transitionMethodology(created.projectSlug, 'bmad', undefined, [])).rejects.toThrow(/owner record/);
    expect(await fs.readFile(ownerFile, 'utf-8')).toBe('{"version":1,"pa');
    expect(await exists(archived(slug))).toBe(true);
    await expect(fs.access(path.join(x, '.bmad-core', 'x-note.md'))).rejects.toThrow();
  }, 60_000);

  it('(10) a full delete removes this path\'s records a move left at another slug', async () => {
    await keptX();
    await cliOnly(y);
    await toolMove(y, z); // carries X's archive to Z's slug, owner still X
    const zSlug = encodeClaudeProjectSlug(z);
    expect(path.resolve((await ownerOf(resolveMethodologyArchiveRoot(zSlug))).path)).toBe(path.resolve(x));

    const { removeSlugRecords } = await import('../../utils/slugRecordAside.js');
    await removeSlugRecords(resolveMethodologyArchiveRoot(slug), x);
    expect(await exists(resolveMethodologyArchiveRoot(zSlug))).toBe(false);
  }, 60_000);
});

describe('#34 — what an earlier project left at a move\'s destination goes aside, the move is not refused', () => {
  /** Every set-aside folder of `zSlug` under each record root, and whether it is marked. */
  async function asidesOf(zSlug: string): Promise<Array<{ root: string; superseded: boolean }>> {
    const out: Array<{ root: string; superseded: boolean }> = [];
    for (const root of [path.dirname(guardedBaselineService.dirFor(z)), path.dirname(resolveMethodologyArchiveRoot(zSlug)), path.dirname(localBackupDir(zSlug))]) {
      for (const name of await fs.readdir(root).catch(() => [] as string[])) {
        if (name.startsWith(`.orphan-${zSlug}-`)) out.push({ root, superseded: (await ownerOf(path.join(root, name))).superseded !== undefined });
      }
    }
    return out;
  }

  it('(15) a project with all three records moved where an earlier one left all three: preview and move go through', async () => {
    const zSlug = encodeClaudeProjectSlug(z);
    await keptAt(z);
    await fs.rm(z, { recursive: true, force: true });
    await withTurnedOffHook(y);
    await write(archived(slug), { from: 'y' });
    await projectService.writeProjectSettings(y, { permissionModeOverride: 'plan' });

    const service = await getProjectRelocationService();
    expect((await service.plan(slug, z)).plan?.blockers).toEqual([]);
    await hammocMove(y, z);

    expect(await projectService.getEffectivePermissionMode(z)).toBe('plan');
    expect(path.resolve((await ownerOf(guardedBaselineService.dirFor(z))).path)).toBe(path.resolve(z));
    expect(JSON.parse(await fs.readFile(archived(zSlug), 'utf-8'))).toEqual({ from: 'y' });
    expect(await disabledStopHooks(zSlug)).toBe(1);
    expect((await ownerOf(localBackupDir(zSlug))).superseded).toBeUndefined();
    // The earlier project's three are kept aside, marked not to be taken back.
    expect(await asidesOf(zSlug)).toEqual([
      { root: path.dirname(guardedBaselineService.dirFor(z)), superseded: true },
      { root: path.dirname(resolveMethodologyArchiveRoot(zSlug)), superseded: true },
      { root: path.dirname(localBackupDir(zSlug)), superseded: true },
    ]);
  }, 60_000);

  it('(15b) a plain registered project (never wrote a setting) moved where an earlier project left its baseline', async () => {
    await keptAt(z);
    await fs.rm(z, { recursive: true, force: true });
    await projectService.createProject({ path: y, methodology: 'none' });
    await hammocMove(y, z);
    expect(await projectService.getEffectivePermissionMode(z)).toBe('acceptEdits');
  }, 60_000);

  it('(16) new-A: undone to an origin an earlier project took and left — the undo finishes on the project\'s own values', async () => {
    await withTurnedOffHook(y);
    await projectService.writeProjectSettings(y, { permissionModeOverride: 'plan' });
    const journalId = await hammocMove(y, z);
    await keptAt(y);
    await fs.rm(y, { recursive: true, force: true });

    await hammocUndo(journalId);
    expect(await exists(z)).toBe(false);
    expect(await projectService.getEffectivePermissionMode(y)).toBe('plan');
    expect(path.resolve((await ownerOf(guardedBaselineService.dirFor(y))).path)).toBe(path.resolve(y));
    expect(await exists(guardedBaselineService.dirFor(z))).toBe(false);
    expect(await disabledStopHooks(slug)).toBe(1);
    expect((await ownerOf(localBackupDir(slug))).superseded).toBeUndefined();
    for (const root of [path.dirname(guardedBaselineService.dirFor(y)), path.dirname(resolveMethodologyArchiveRoot(slug)), path.dirname(localBackupDir(slug))]) {
      expect(await asidesOwnedBy(root, y)).toEqual([]); // the earlier project's: kept, marked
    }
  }, 60_000);

  it('(17) new-A: a record at the origin that cannot be set aside refuses the undo before anything moves', async () => {
    await projectService.createProject({ path: y, methodology: 'none' });
    const journalId = await hammocMove(y, z);
    await write(path.join(guardedBaselineService.dirFor(y), 'owner.json'), '{"version":1,"pa');

    const service = await getProjectRelocationService();
    expect(await service.undo(journalId)).toMatchObject({
      started: false,
      rejected: 'blocked',
      details: { blockers: [expect.objectContaining({ reason: 'tool-blocked', code: 'HAMMOC_GUARDED_DIR_CONFLICT' })] },
    });
    expect(await exists(z)).toBe(true);
    expect(await exists(y)).toBe(false);
    const tool = await loadAgentRepoMove();
    expect((await tool.listMoves({ home })).find((m) => m.id === journalId)?.status).toBe('done');
  }, 60_000);

  it('(18) new-A: an origin taken again by another folder refuses the undo before anything moves', async () => {
    await projectService.createProject({ path: y, methodology: 'none' });
    const journalId = await hammocMove(y, z);
    await fs.mkdir(y, { recursive: true });

    const service = await getProjectRelocationService();
    expect(await service.undo(journalId)).toMatchObject({
      started: false,
      rejected: 'blocked',
      details: { blockers: [expect.objectContaining({ reason: 'tool-blocked', code: 'BOTH_PATHS_EXIST' })] },
    });
    expect(await exists(guardedBaselineService.dirFor(z))).toBe(true);
    const tool = await loadAgentRepoMove();
    expect((await tool.listMoves({ home })).find((m) => m.id === journalId)?.status).toBe('done');
  }, 60_000);

  it('(19) new-A: an undo left incomplete on an earlier project\'s baseline finishes when sent again', async () => {
    await projectService.createProject({ path: y, methodology: 'none' });
    await projectService.writeProjectSettings(y, { permissionModeOverride: 'plan' });
    const journalId = await hammocMove(y, z);
    // What an earlier project at y left, which an undo before this fix did not set aside.
    await write(path.join(guardedBaselineService.dirFor(y), 'owner.json'), { version: 1, path: y });
    await write(path.join(guardedBaselineService.dirFor(y), 'settings.json'), { version: 1, accepted: { permissionModeOverride: 'bypassPermissions' }, pending: {} });
    const tool = await loadAgentRepoMove();
    expect((await tool.undoMove({ home, id: journalId })).failures.map((f) => f.code)).toContain('BOTH_PATHS_EXIST');
    expect(await exists(y)).toBe(true);

    await hammocUndo(journalId);
    expect(await projectService.getEffectivePermissionMode(y)).toBe('plan');
    expect(await exists(guardedBaselineService.dirFor(z))).toBe(false);
  }, 60_000);

  it('(21) verify27: an undo left incomplete by another step keeps the records it already brought back when sent again', async () => {
    await withTurnedOffHook(y);
    await write(archived(slug), { from: 'y' });
    await projectService.writeProjectSettings(y, { permissionModeOverride: 'plan' });
    const journalId = await hammocMove(y, z);
    // The project folder's step fails (a folder in the way, as a busy one would) — the three
    // record renames are undone around it, so the origin's slug holds the project's own.
    await fs.mkdir(y, { recursive: true });
    const tool = await loadAgentRepoMove();
    expect((await tool.undoMove({ home, id: journalId })).failures.map((f) => f.code)).toEqual(['BOTH_PATHS_EXIST']);
    expect(await exists(guardedBaselineService.dirFor(y))).toBe(true);
    await fs.rm(y, { recursive: true, force: true });
    await write(path.join(z, '.hammoc', 'settings.json'), { permissionModeOverride: 'bypassPermissions' });

    await hammocUndo(journalId);
    expect(await exists(z)).toBe(false);
    expect(await projectService.getEffectivePermissionMode(y)).toBe('plan');
    expect(path.resolve((await ownerOf(guardedBaselineService.dirFor(y))).path)).toBe(path.resolve(y));
    expect(path.resolve((await ownerOf(resolveMethodologyArchiveRoot(slug))).path)).toBe(path.resolve(y));
    expect(await exists(archived(slug))).toBe(true);
    expect(await disabledStopHooks(slug)).toBe(1);
    expect((await ownerOf(localBackupDir(slug))).superseded).toBeUndefined();
    for (const root of [path.dirname(guardedBaselineService.dirFor(y)), path.dirname(resolveMethodologyArchiveRoot(slug)), path.dirname(localBackupDir(slug))]) {
      expect((await fs.readdir(root)).filter((n) => n.startsWith('.orphan-'))).toEqual([]);
    }
  }, 60_000);

  it.each([
    ['a project list read in between', true],
    ['only the undo sent again', false],
  ])('(22) verify28: records a partial undo brought back to an origin that holds a folder stay the project\'s — %s', async (_name, listFirst) => {
    await withTurnedOffHook(y);
    await write(archived(slug), { from: 'y' });
    await projectService.writeProjectSettings(y, { permissionModeOverride: 'plan' });
    const journalId = await hammocMove(y, z);
    // A wider value nobody accepted, waiting at the new location.
    await write(path.join(z, '.hammoc', 'settings.json'), { permissionModeOverride: 'bypassPermissions' });
    expect(await projectService.getEffectivePermissionMode(z)).toBe('plan');
    // A copy back across volumes that finished but could not delete its source: the origin
    // holds the whole project, the project folder's step fails, the record renames are undone.
    await fs.cp(z, y, { recursive: true });
    const tool = await loadAgentRepoMove();
    expect((await tool.undoMove({ home, id: journalId })).failures.map((f) => f.code)).toEqual(['BOTH_PATHS_EXIST']);
    await fs.rm(z, { recursive: true, force: true });
    if (listFirst) await projectService.scanProjects();

    await hammocUndo(journalId);
    expect(await projectService.getEffectivePermissionMode(y)).toBe('plan');
    expect(path.resolve((await ownerOf(guardedBaselineService.dirFor(y))).path)).toBe(path.resolve(y));
    expect(path.resolve((await ownerOf(resolveMethodologyArchiveRoot(slug))).path)).toBe(path.resolve(y));
    expect(await exists(archived(slug))).toBe(true);
    expect(await disabledStopHooks(slug)).toBe(1);
    for (const root of [path.dirname(guardedBaselineService.dirFor(y)), path.dirname(resolveMethodologyArchiveRoot(slug)), path.dirname(localBackupDir(slug))]) {
      expect((await fs.readdir(root)).filter((n) => n.startsWith('.orphan-'))).toEqual([]);
    }
  }, 60_000);

  it('(20) a destination record whose owner record cannot be read still refuses the move — preview and apply alike', async () => {
    const zSlug = encodeClaudeProjectSlug(z);
    await write(path.join(guardedBaselineService.dirFor(z), 'owner.json'), '{"version":1,"pa');
    await projectService.createProject({ path: y, methodology: 'none' });

    const service = await getProjectRelocationService();
    const blocked = expect.objectContaining({ reason: 'tool-blocked', code: 'HAMMOC_GUARDED_DIR_CONFLICT' });
    expect((await service.plan(slug, z)).plan?.blockers).toEqual([blocked]);
    expect(await service.apply(slug, { to: z })).toMatchObject({ started: false, rejected: 'blocked', details: { blockers: [blocked] } });
    expect(await fs.readFile(path.join(guardedBaselineService.dirFor(z), 'owner.json'), 'utf-8')).toBe('{"version":1,"pa');
    expect(zSlug).not.toBe(slug);
  }, 60_000);
});

describe('verify29 — an unfinished move holds its paths and slugs until it is undone', () => {
  const journalFile = (id: string) => path.join(home, '.agent-repo-move', 'journal', id, 'journal.json');

  async function editJournal(id: string, edit: (j: { status: string; meta: Record<string, unknown>; entries: unknown }) => void): Promise<void> {
    const j = JSON.parse(await fs.readFile(journalFile(id), 'utf-8'));
    edit(j);
    await fs.writeFile(journalFile(id), JSON.stringify(j, null, 2), 'utf-8');
  }

  /** The project folder's step fails (a folder in the way, as a busy one would); the record renames are undone around it. */
  async function partialUndo(journalId: string): Promise<void> {
    await fs.mkdir(y, { recursive: true });
    const tool = await loadAgentRepoMove();
    expect((await tool.undoMove({ home, id: journalId })).failures.map((f) => f.code)).toEqual(['BOTH_PATHS_EXIST']);
    await fs.rm(y, { recursive: true, force: true });
  }

  /** Y with all three records and `plan` accepted. */
  async function yWithRecords(): Promise<void> {
    await withTurnedOffHook(y);
    await write(archived(slug), { from: 'y' });
    await projectService.writeProjectSettings(y, { permissionModeOverride: 'plan' });
  }

  async function orphans(): Promise<string[]> {
    const out: string[] = [];
    for (const root of [path.dirname(guardedBaselineService.dirFor(y)), path.dirname(resolveMethodologyArchiveRoot(slug)), path.dirname(localBackupDir(slug))]) {
      out.push(...(await fs.readdir(root).catch(() => [] as string[])).filter((n) => n.startsWith('.orphan-')));
    }
    return out;
  }

  async function backAtYWithItsOwn(expected = 'plan'): Promise<void> {
    expect(await exists(z)).toBe(false);
    expect(await projectService.getEffectivePermissionMode(y)).toBe(expected);
    expect(path.resolve((await ownerOf(guardedBaselineService.dirFor(y))).path)).toBe(path.resolve(y));
    expect(await exists(archived(slug))).toBe(true);
    expect(await disabledStopHooks(slug)).toBe(1);
    expect(await orphans()).toEqual([]);
  }

  it('(23) verify29 ⓑ: the moved location read between two attempts (an earlier move to the origin) takes nothing back', async () => {
    const w = path.join(base, 'orig', 'app');
    const wSlug = encodeClaudeProjectSlug(w);
    await withTurnedOffHook(w);
    await write(archived(wSlug), { from: 'y' });
    await projectService.writeProjectSettings(w, { permissionModeOverride: 'plan' });
    await fs.mkdir(path.dirname(y), { recursive: true });
    await hammocMove(w, y);
    const journalId = await hammocMove(y, z);
    await partialUndo(journalId);
    await write(path.join(z, '.hammoc', 'settings.json'), { permissionModeOverride: 'bypassPermissions' });

    expect(await projectService.getEffectivePermissionMode(z)).toBe('plan');
    expect(await exists(guardedBaselineService.dirFor(z))).toBe(false);
    await hammocUndo(journalId);
    await backAtYWithItsOwn();
    await fs.rm(path.join(projectService.getClaudeProjectsDir(), wSlug), { recursive: true, force: true });
  }, 60_000);

  it('(24) the moved location of a half undone move runs on the accepted values and adopts nothing', async () => {
    await yWithRecords();
    const journalId = await hammocMove(y, z);
    await partialUndo(journalId);
    await write(path.join(z, '.hammoc', 'settings.json'), { permissionModeOverride: 'bypassPermissions' });

    expect(await projectService.getEffectivePermissionMode(z)).toBe('plan');
    for (const dir of [guardedBaselineService.dirFor(z), resolveMethodologyArchiveRoot(encodeClaudeProjectSlug(z)), localBackupDir(encodeClaudeProjectSlug(z))]) {
      expect(await exists(dir)).toBe(false);
    }
    await hammocUndo(journalId);
    await backAtYWithItsOwn();
  }, 60_000);

  it('(25) a move whose rollback stopped at the project folder: the moved location sets nothing aside, adopts nothing', async () => {
    await yWithRecords();
    const journalId = await hammocMove(y, z);
    await partialUndo(journalId);
    // As an apply that failed late leaves it: rolled back but for the project folder, owners never rewritten.
    await editJournal(journalId, (j) => {
      j.status = 'rollback-incomplete';
      delete j.meta.finishedAt;
    });
    for (const dir of [guardedBaselineService.dirFor(y), resolveMethodologyArchiveRoot(slug)]) await write(path.join(dir, 'owner.json'), { version: 1, path: y });
    await write(path.join(z, '.hammoc', 'settings.json'), { permissionModeOverride: 'bypassPermissions' });

    expect(await projectService.getEffectivePermissionMode(z)).toBe('plan');
    expect(await exists(guardedBaselineService.dirFor(z))).toBe(false);
    await hammocUndo(journalId);
    await backAtYWithItsOwn();
  }, 60_000);

  it('(26) an interrupted move (its process gone): neither path changes a record — the undo brings the accepted values back', async () => {
    await yWithRecords();
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    await editJournal(journalId, (j) => {
      j.status = 'in-progress';
      delete j.meta.finishedAt;
      j.meta.pid = gone;
      j.meta.host = os.hostname();
    });
    // Cut off before Hammoc rewrote the owners.
    for (const dir of [guardedBaselineService.dirFor(z), resolveMethodologyArchiveRoot(zSlug)]) await write(path.join(dir, 'owner.json'), { version: 1, path: y });
    await write(path.join(z, '.hammoc', 'settings.json'), { permissionModeOverride: 'bypassPermissions' });

    expect(await projectService.getEffectivePermissionMode(z)).toBe('plan');
    expect(await projectService.getEffectivePermissionMode(y)).toBe('acceptEdits');
    expect(path.resolve((await ownerOf(guardedBaselineService.dirFor(z))).path)).toBe(path.resolve(y));
    expect(await exists(guardedBaselineService.dirFor(y))).toBe(false);
    expect(await orphans()).toEqual([]);
    await hammocUndo(journalId);
    await backAtYWithItsOwn();
  }, 60_000);

  it('(27) the other side of a held move (a copy left at the origin) runs narrower and changes nothing', async () => {
    await yWithRecords();
    const journalId = await hammocMove(y, z);
    await write(path.join(z, '.hammoc', 'settings.json'), { permissionModeOverride: 'bypassPermissions' });
    await fs.cp(z, y, { recursive: true });
    const tool = await loadAgentRepoMove();
    expect((await tool.undoMove({ home, id: journalId })).failures.map((f) => f.code)).toEqual(['BOTH_PATHS_EXIST']);

    expect((await projectService.readGuardedProjectSettings(y)).guardedRecordUnreadable).toBe(true);
    // RU-09.1.1 v2 #71: why — the move holds it (its undo is the way back), not a record unreadable.
    expect((await projectService.readGuardedProjectSettings(y)).guardedRecordHeldByMove).toBe(true);
    expect(await guardedBaselineService.heldByMove(y)).toBe(true);
    expect(await guardedBaselineService.heldByMove(z)).toBe(false);
    expect(await projectService.getEffectivePermissionMode(y)).toBe('acceptEdits');
    expect(await projectService.isMethodologyArchived(slug, 'bmad', y)).toBe(false);
    expect(path.resolve((await ownerOf(guardedBaselineService.dirFor(y))).path)).toBe(path.resolve(z));
    expect(await orphans()).toEqual([]);
    await fs.rm(z, { recursive: true, force: true });
    await hammocUndo(journalId);
    await backAtYWithItsOwn();
  }, 60_000);

  it('(28) a save on the moving project while held goes to the record the journal shows, and comes back with it', async () => {
    await yWithRecords();
    const journalId = await hammocMove(y, z);
    await partialUndo(journalId);

    await projectService.writeProjectSettings(z, { permissionModeOverride: 'default' });
    expect(await projectService.getEffectivePermissionMode(z)).toBe('default');
    expect(await exists(guardedBaselineService.dirFor(z))).toBe(false);
    await hammocUndo(journalId);
    await backAtYWithItsOwn('default');
  }, 60_000);

  it('(29) a new project registered at the other side while held uses nothing of the moved one\'s; the undo is refused', async () => {
    await yWithRecords();
    const journalId = await hammocMove(y, z);
    await partialUndo(journalId);

    await projectService.createProject({ path: y, methodology: 'none' });
    expect(await projectService.getEffectivePermissionMode(y)).toBe('acceptEdits');
    expect(path.resolve((await ownerOf(guardedBaselineService.dirFor(y))).path)).toBe(path.resolve(z));
    expect(await orphans()).toEqual([]);
    const service = await getProjectRelocationService();
    expect(await service.undo(journalId)).toMatchObject({ started: false, rejected: 'blocked', details: { blockers: [expect.objectContaining({ code: 'BOTH_PATHS_EXIST' })] } });
  }, 60_000);

  it('(30) finished outside Hammoc (the tool\'s own undo): the origin reads its accepted values and owns its records', async () => {
    await yWithRecords();
    const journalId = await hammocMove(y, z);
    await partialUndo(journalId);
    const tool = await loadAgentRepoMove();
    expect((await tool.undoMove({ home, id: journalId })).failures).toEqual([]);

    await backAtYWithItsOwn();
  }, 60_000);

  it('(31) an unfinished move whose steps cannot be read: both paths run narrower, nothing changes', async () => {
    await yWithRecords();
    const journalId = await hammocMove(y, z);
    await partialUndo(journalId);
    await write(path.join(z, '.hammoc', 'settings.json'), { permissionModeOverride: 'bypassPermissions' });
    await editJournal(journalId, (j) => {
      j.entries = 'unreadable';
    });

    expect((await projectService.readGuardedProjectSettings(z)).guardedRecordUnreadable).toBe(true);
    expect(await projectService.getEffectivePermissionMode(z)).toBe('acceptEdits');
    expect(await exists(guardedBaselineService.dirFor(z))).toBe(false);
    expect(path.resolve((await ownerOf(guardedBaselineService.dirFor(y))).path)).toBe(path.resolve(z));
    expect(await orphans()).toEqual([]);
    await fs.rm(path.dirname(journalFile(journalId)), { recursive: true, force: true });
  }, 60_000);

  it('(32) verify30 new-A: an undo cut off half-way (the journal still `done`) holds like one that failed — the retry keeps what came back', async () => {
    await yWithRecords();
    const journalId = await hammocMove(y, z);
    await partialUndo(journalId);
    // As an undo the server stopped in the middle of leaves it: the steps taken back are marked,
    // the status is set only at the end.
    await editJournal(journalId, (j) => {
      j.status = 'done';
      delete (j as { failures?: unknown }).failures;
    });
    await write(path.join(z, '.hammoc', 'settings.json'), { permissionModeOverride: 'bypassPermissions' });

    expect(await projectService.getEffectivePermissionMode(z)).toBe('plan');
    expect(await exists(guardedBaselineService.dirFor(z))).toBe(false);
    const service = await getProjectRelocationService();
    expect((await service.list({ state: 'unfinished' })).map((r) => r.journalId)).toContain(journalId);
    await service.detectUnfinishedOnBoot();
    expect(relocationGate.isUnfinishedSlug(slug)).toBe(true);
    await hammocUndo(journalId);
    await backAtYWithItsOwn();
  }, 60_000);

  it('(33) verify30: the other side of a held move (a copy left at the origin) lists none of the moved project\'s turned-off local items and writes none', async () => {
    await yWithRecords();
    const turnedOff = (await harnessHookService.listCards(slug)).cardsByEvent.Stop.find((c) => c.disabledByBackup)!;
    const journalId = await hammocMove(y, z);
    await fs.cp(z, y, { recursive: true });
    const tool = await loadAgentRepoMove();
    expect((await tool.undoMove({ home, id: journalId })).failures.map((f) => f.code)).toEqual(['BOTH_PATHS_EXIST']);

    expect(await disabledStopHooks(slug)).toBe(0);
    await expect(harnessHookService.updateHook(turnedOff, { enabled: true, expectedMtime: turnedOff.mtime })).rejects.toBeTruthy();
    await write(path.join(y, '.claude', 'settings.local.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo copy' }] }] } });
    const list = await harnessHookService.listCards(slug);
    const on = list.cardsByEvent.Stop.find((c) => c.scope === 'local' && !c.disabledByBackup)!;
    await expect(harnessHookService.updateHook(on, { enabled: false, expectedMtime: on.mtime, expectedBackupMtime: list.backupMtimeByScope.local }))
      .rejects.toMatchObject({ code: 'HARNESS_RECORD_HELD' });
    expect(JSON.parse(await fs.readFile(path.join(y, '.claude', 'settings.local.json'), 'utf-8')).hooks.Stop).toHaveLength(1);
    expect(await localBackupWithheld({ scope: 'user', relativePath: localBackupRelativePath(slug, 'mcp.disabled.json') })).toBe(true);
    expect(await localBackupWithheld({ scope: 'user', relativePath: localBackupRelativePath(encodeClaudeProjectSlug(z), 'mcp.disabled.json') })).toBe(false);

    await fs.rm(y, { recursive: true, force: true });
    await hammocUndo(journalId);
    await backAtYWithItsOwn();
  }, 60_000);

  it('(34) verify30: a new project registered at the other side while held lists none of the moved one\'s turned-off local items', async () => {
    await yWithRecords();
    const journalId = await hammocMove(y, z);
    await partialUndo(journalId);

    await projectService.createProject({ path: y, methodology: 'none' });
    expect(await disabledStopHooks(slug)).toBe(0);
    expect(await exists(path.join(localBackupDir(slug), 'hooks.disabled.json'))).toBe(true);
    await fs.rm(path.dirname(journalFile(journalId)), { recursive: true, force: true });
  }, 60_000);

  it('(35) verify31 new-A: the backup of an undo cut off half-way (the journal still `done`) is not deleted — the undo can still finish', async () => {
    await yWithRecords();
    const journalId = await hammocMove(y, z);
    await partialUndo(journalId);
    await editJournal(journalId, (j) => {
      j.status = 'done';
      delete (j as { failures?: unknown }).failures;
    });

    const service = await getProjectRelocationService();
    expect(await service.forgetBackup(journalId)).toMatchObject({ rejected: 'not-undoable', details: { code: 'NOT_FINISHED' } });
    expect(await exists(path.join(path.dirname(journalFile(journalId)), 'backup'))).toBe(true);
    expect((await service.list({ state: 'unfinished' })).map((r) => r.journalId)).toContain(journalId);
    await hammocUndo(journalId);
    await backAtYWithItsOwn();
  }, 60_000);

  /**
   * An undo cut off half-way (the journal still `done`) whose backup was deleted all the same — as
   * the tool's `forget` up to 0.5.0, or another process's forget racing an undo, leaves it. The
   * bundled 0.5.1 refuses that forget, so the state is written directly (RU-09.1.1 v2 verify34 new-A).
   */
  async function forgotten(journalId: string): Promise<void> {
    await editJournal(journalId, (j) => {
      j.status = 'done';
      delete (j as { failures?: unknown }).failures;
    });
    const backup = path.join(path.dirname(journalFile(journalId)), 'backup');
    const tool = await loadAgentRepoMove();
    await expect(tool.forgetMove({ home, id: journalId })).rejects.toMatchObject({ code: 'NOT_FINISHED' });
    expect(await exists(backup)).toBe(true);
    await fs.rm(backup, { recursive: true, force: true });
    await editJournal(journalId, (j) => Object.assign(j, { backupForgotten: true, forgottenAt: new Date().toISOString() }));
  }

  /** The transcripts a move and its undo just rewrote, made old — the tool refuses recent writes. */
  async function ageHistories(): Promise<void> {
    const projects = projectService.getClaudeProjectsDir();
    const past = new Date(Date.now() - 3_600_000);
    for (const name of await fs.readdir(projects).catch(() => [] as string[])) {
      for (const f of await fs.readdir(path.join(projects, name)).catch(() => [] as string[])) {
        if (f.endsWith('.jsonl')) await fs.utimes(path.join(projects, name, f), past, past);
      }
    }
  }

  /** A look at the unfinished moves starts the settle of a forgotten one; wait for it to end. */
  async function settled(): Promise<RelocationRecord[]> {
    const service = await getProjectRelocationService();
    await service.list({ state: 'unfinished' });
    await forgottenMoveSettlesIdle();
    return service.list({ state: 'unfinished' });
  }

  /** The hold is gone: no banner, no deferral of either slug, no move refused for it. */
  async function letGo(journalId: string, slugs: string[]): Promise<void> {
    const service = await getProjectRelocationService();
    await ageHistories();
    expect((await settled()).map((r) => r.journalId)).not.toContain(journalId);
    await service.detectUnfinishedOnBoot();
    for (const s of slugs) expect(relocationGate.isUnfinishedSlug(s)).toBe(false);
  }

  it('(36) verify32 (owner 27 ⓐ): a cut-off undo whose backup is gone, its project folder left at the moved location — the records follow the folder there and the hold lifts', async () => {
    await yWithRecords();
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    await partialUndo(journalId);
    await forgotten(journalId);
    await write(path.join(z, '.hammoc', 'settings.json'), { permissionModeOverride: 'bypassPermissions' });

    await letGo(journalId, [slug, zSlug]);
    // The accepted values travel with the records — nothing is adopted afresh.
    expect(await projectService.getEffectivePermissionMode(z)).toBe('plan');
    for (const dir of [guardedBaselineService.dirFor(z), resolveMethodologyArchiveRoot(zSlug), localBackupDir(zSlug)]) {
      expect(path.resolve((await ownerOf(dir)).path)).toBe(path.resolve(z));
    }
    expect(await projectService.isMethodologyArchived(zSlug, 'bmad', z)).toBe(true);
    expect(await exists(path.join(localBackupDir(zSlug), 'hooks.disabled.json'))).toBe(true);
    for (const dir of [guardedBaselineService.dirFor(y), resolveMethodologyArchiveRoot(slug), localBackupDir(slug)]) {
      expect(await exists(dir)).toBe(false);
    }
    expect(await orphans()).toEqual([]);
    // A project registered at the origin since takes nothing of the moved one's.
    await projectService.createProject({ path: y, methodology: 'none' });
    expect(await disabledStopHooks(slug)).toBe(0);
    for (const dir of [guardedBaselineService.dirFor(z), resolveMethodologyArchiveRoot(zSlug), localBackupDir(zSlug)]) {
      expect(path.resolve((await ownerOf(dir)).path)).toBe(path.resolve(z));
    }
    await fs.rm(path.join(projectService.getClaudeProjectsDir(), zSlug), { recursive: true, force: true });
  }, 60_000);

  it('(37) verify32 (owner 27 ⓐ): the same with the project folder back at the origin and a record left at the moved slug — it comes back to the origin', async () => {
    await yWithRecords();
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    // A folder in the way of the baseline's rename back: that step fails, the rest is undone.
    const blocker = guardedBaselineService.dirFor(y);
    await fs.mkdir(blocker, { recursive: true });
    const tool = await loadAgentRepoMove();
    expect((await tool.undoMove({ home, id: journalId })).failures.map((f) => f.code)).toEqual(['BOTH_PATHS_EXIST']);
    await fs.rm(blocker, { recursive: true, force: true });
    expect(await exists(guardedBaselineService.dirFor(z))).toBe(true);
    await forgotten(journalId);
    await write(path.join(y, '.hammoc', 'settings.json'), { permissionModeOverride: 'bypassPermissions' });

    await letGo(journalId, [slug, zSlug]);
    await backAtYWithItsOwn();
    expect(await exists(guardedBaselineService.dirFor(z))).toBe(false);
  }, 60_000);

  it('(38) verify32: a forgotten one whose steps cannot be read stays held — the narrower side', async () => {
    await yWithRecords();
    const journalId = await hammocMove(y, z);
    await partialUndo(journalId);
    await forgotten(journalId);
    // As an older tool's forget of an incomplete undo would leave it, its steps unreadable.
    await editJournal(journalId, (j) => {
      j.status = 'undo-incomplete';
      j.entries = 'unreadable';
    });
    await write(path.join(z, '.hammoc', 'settings.json'), { permissionModeOverride: 'bypassPermissions' });

    const service = await getProjectRelocationService();
    expect((await service.list({ state: 'unfinished' })).map((r) => r.journalId)).toContain(journalId);
    expect((await projectService.readGuardedProjectSettings(z)).guardedRecordUnreadable).toBe(true);
    expect(await projectService.getEffectivePermissionMode(z)).toBe('acceptEdits');
    expect(path.resolve((await ownerOf(guardedBaselineService.dirFor(y))).path)).toBe(path.resolve(z));
    await fs.rm(path.dirname(journalFile(journalId)), { recursive: true, force: true });
  }, 60_000);

  it('(39) verify32 (owner 28 ⓑ): on the moving project\'s side while held, turning local items off or on and a methodology switch are refused — the undo lifts it', async () => {
    await yWithRecords();
    const journalId = await hammocMove(y, z);
    // Back at the origin but for the baseline's rename: y is the moving project's side.
    const blocker = guardedBaselineService.dirFor(y);
    await fs.mkdir(blocker, { recursive: true });
    const tool = await loadAgentRepoMove();
    expect((await tool.undoMove({ home, id: journalId })).failures.map((f) => f.code)).toEqual(['BOTH_PATHS_EXIST']);
    await fs.rm(blocker, { recursive: true, force: true });
    const localFile = path.join(y, '.claude', 'settings.local.json');
    await write(localFile, { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo on' }] }] } });

    const list = await harnessHookService.listCards(slug);
    const on = list.cardsByEvent.Stop.find((c) => c.scope === 'local' && !c.disabledByBackup)!;
    const off = list.cardsByEvent.Stop.find((c) => c.disabledByBackup)!;
    const backupBefore = await fs.readFile(path.join(localBackupDir(slug), 'hooks.disabled.json'), 'utf-8');
    const localBefore = await fs.readFile(localFile, 'utf-8');
    await expect(harnessHookService.updateHook(on, { enabled: false, expectedMtime: on.mtime, expectedBackupMtime: list.backupMtimeByScope.local }))
      .rejects.toMatchObject({ code: 'HARNESS_RECORD_HELD' });
    await expect(harnessHookService.updateHook(off, { enabled: true, expectedMtime: off.mtime }))
      .rejects.toMatchObject({ code: 'HARNESS_RECORD_HELD' });
    expect(await fs.readFile(localFile, 'utf-8')).toBe(localBefore);
    expect(await fs.readFile(path.join(localBackupDir(slug), 'hooks.disabled.json'), 'utf-8')).toBe(backupBefore);
    await expect(projectService.transitionMethodology(slug, 'bmad', undefined, [])).rejects.toMatchObject({ code: 'RELOCATION_UNFINISHED' });
    expect(await exists(archived(slug))).toBe(true);

    await hammocUndo(journalId);
    const after = await harnessHookService.listCards(slug);
    const back = after.cardsByEvent.Stop.find((c) => c.disabledByBackup)!;
    await harnessHookService.updateHook(back, { enabled: true, expectedMtime: back.mtime });
    expect(await disabledStopHooks(slug)).toBe(0);
  }, 60_000);

  // ── verify36 (#35 · new-A · new-B, owner answer 29 ⓐ): the histories follow the project folder ──

  const histories = () => projectService.getClaudeProjectsDir();
  const historyOf = (s: string) => path.join(histories(), s);
  const ledgerFile = () => path.join(home, '.hammoc', 'prompt-schedule.json');
  const runnerMeta = (s: string) => path.join(home, '.hammoc', 'script-runner', s, 'inst1', 'meta.json');
  const journals = async () => (await (await loadAgentRepoMove()).listMoves({ home })).map((m) => m.id);

  /**
   * Y's Claude conversation (and, with `all`, a paused runner and a schedule). No Codex thread index:
   * under Vite the tool cannot load `node:sqlite` and leaves the index alone on every move — the
   * settle hands Codex to the same records-only move as Claude, which plans the index in Node.
   */
  async function yHistories(all: boolean): Promise<void> {
    const past = new Date(Date.now() - 3_600_000);
    const transcript = path.join(historyOf(slug), 's1.jsonl');
    // Timed, as the engine writes a conversation's turns: what a closing engine adds is judged against it (#52).
    await write(transcript, `${JSON.stringify({ type: 'user', cwd: y, sessionId: 's1', timestamp: past.toISOString(), message: { role: 'user', content: 'hi' } })}\n`);
    await fs.utimes(transcript, past, past);
    if (!all) return;
    const store = new CheckpointStore(slug, 'inst1');
    store.init({ scriptName: null, displayName: 'ad-hoc #1', createdAt: past.toISOString(), state: 'created', initialSource: 'return 1;' });
    store.updateState('paused', 'paused by the user');
    sharedScriptRunnerRegistry.restore(slug);
    const at = Date.now() + 3_600_000;
    await write(ledgerFile(), {
      entries: [{ id: 's1', prompt: 'y', target: { kind: 'new-session', projectSlug: slug, workingDirectory: y }, recurrence: { kind: 'once', at }, nextFireAt: at, permissionMode: 'default', origin: 'user', status: 'active', createdAt: Date.now(), timezone: 'UTC' }],
    });
  }

  async function dropHistories(slugs: string[]): Promise<void> {
    for (const s of slugs) {
      sharedScriptRunnerRegistry.unloadProject(s);
      await fs.rm(historyOf(s), { recursive: true, force: true });
      await fs.rm(path.join(home, '.hammoc', 'script-runner', s), { recursive: true, force: true });
      await fs.rm(path.join(home, '.hammoc', 'observability', `${s}.jsonl`), { force: true });
    }
    await fs.rm(ledgerFile(), { force: true });
  }

  const listed = async (p: string) => (await projectService.scanProjects()).filter((x) => path.resolve(x.originalPath) === path.resolve(p));

  it('(40) #35 · new-A: project folder left at the moved location — the conversation, the runner and the schedule follow it, and the project is listed there', async () => {
    await yWithRecords();
    await yHistories(true);
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    await partialUndo(journalId);
    // The undo brought every record back to the origin; only the folder stayed moved.
    expect(await exists(path.join(historyOf(slug), 's1.jsonl'))).toBe(true);
    await forgotten(journalId);
    try {
      await letGo(journalId, [slug, zSlug]);
      // Listed at its folder, with its conversation.
      expect((await listed(z)).map((p) => p.projectSlug)).toEqual([zSlug]);
      expect(await exists(historyOf(slug))).toBe(false);
      const index = JSON.parse(await fs.readFile(path.join(historyOf(zSlug), 'sessions-index.json'), 'utf-8')) as { originalPath: string };
      expect(path.resolve(index.originalPath)).toBe(path.resolve(z));
      expect(JSON.parse((await fs.readFile(path.join(historyOf(zSlug), 's1.jsonl'), 'utf-8')).trim()).cwd).toBe(z);
      // new-A: the paused runner and the schedule are the moved project's — nothing fires into the gone slug.
      expect(await exists(runnerMeta(zSlug))).toBe(true);
      expect(await exists(runnerMeta(slug))).toBe(false);
      expect(sharedScriptRunnerRegistry.list(zSlug).map((d) => [d.instanceId, d.state])).toEqual([['inst1', 'paused']]);
      const ledger = JSON.parse(await fs.readFile(ledgerFile(), 'utf-8')) as { entries: Array<{ target: { projectSlug: string; workingDirectory: string } }> };
      expect(ledger.entries[0].target).toMatchObject({ projectSlug: zSlug, workingDirectory: z });
      // A project registered at the origin since starts without the moved one's conversation.
      await projectService.createProject({ path: y, methodology: 'none' });
      expect(await exists(path.join(historyOf(slug), 's1.jsonl'))).toBe(false);
    } finally {
      await dropHistories([slug, zSlug]);
    }
  }, 60_000);

  it('(41) #35 ⑥: a folder still at the origin keeps it held, says why and moves nothing — once it is gone the next look settles it', async () => {
    await yWithRecords();
    await yHistories(false);
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    await fs.mkdir(y, { recursive: true });
    const tool = await loadAgentRepoMove();
    expect((await tool.undoMove({ home, id: journalId })).failures.map((f) => f.code)).toEqual(['BOTH_PATHS_EXIST']);
    await forgotten(journalId);
    await ageHistories();
    const before = await journals();
    try {
      const held = (await settled()).find((r) => r.journalId === journalId);
      expect(held?.settleProblem).toMatchObject({ reason: 'source-exists', path: y });
      expect(await exists(path.join(historyOf(slug), 's1.jsonl'))).toBe(true);
      expect(await exists(historyOf(zSlug))).toBe(false);
      expect(await exists(guardedBaselineService.dirFor(y))).toBe(true);
      expect(await journals()).toEqual(before);
      // The schedules of both slugs stay deferred meanwhile.
      const service = await getProjectRelocationService();
      await service.detectUnfinishedOnBoot();
      expect(relocationGate.isUnfinishedSlug(zSlug)).toBe(true);

      await fs.rm(y, { recursive: true, force: true });
      resetForgottenMoveSettlesForTests(); // as the retry after a while
      await letGo(journalId, [slug, zSlug]);
      expect((await listed(z)).map((p) => p.projectSlug)).toEqual([zSlug]);
      expect(await exists(path.join(historyOf(zSlug), 's1.jsonl'))).toBe(true);
    } finally {
      await dropHistories([slug, zSlug]);
    }
  }, 60_000);

  it('(42) new-B: only the history folder\'s rename back failed — it comes back to the origin by the journal, one card, and a new conversation keeps the old one listed', async () => {
    await yWithRecords();
    await yHistories(false);
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    const blocker = historyOf(slug);
    await fs.mkdir(blocker, { recursive: true });
    const tool = await loadAgentRepoMove();
    expect((await tool.undoMove({ home, id: journalId })).failures.map((f) => f.code)).toEqual(['BOTH_PATHS_EXIST']);
    await fs.rm(blocker, { recursive: true, force: true });
    // The folder is back; the history kept the moved slug but names the origin inside.
    expect(await exists(y)).toBe(true);
    expect(JSON.parse((await fs.readFile(path.join(historyOf(zSlug), 's1.jsonl'), 'utf-8')).trim()).cwd).toBe(y);
    await forgotten(journalId);
    const before = await journals();
    try {
      await letGo(journalId, [slug, zSlug]);
      expect(await exists(path.join(historyOf(slug), 's1.jsonl'))).toBe(true);
      expect(await exists(historyOf(zSlug))).toBe(false);
      expect((await listed(y)).map((p) => p.projectSlug)).toEqual([slug]);
      // Nothing left for the records-only move: no empty move is journaled.
      expect(await journals()).toEqual(before);
      await backAtYWithItsOwn();
      // The Claude CLI writes a new conversation to the origin's slug: the old one is in the same folder.
      await write(path.join(historyOf(slug), 's2.jsonl'), `${JSON.stringify({ type: 'user', cwd: y, sessionId: 's2' })}\n`);
      expect(await exists(path.join(historyOf(slug), 's1.jsonl'))).toBe(true);
      expect((await listed(y)).map((p) => p.projectSlug)).toEqual([slug]);
    } finally {
      await dropHistories([slug, zSlug]);
    }
  }, 60_000);

  it('(43) new-B: another history folder where the project\'s must go is neither merged nor moved aside — held with why; once moved away the next look settles it', async () => {
    await yWithRecords();
    await yHistories(false);
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    const blocker = historyOf(slug);
    await fs.mkdir(blocker, { recursive: true });
    await write(path.join(blocker, 'other.jsonl'), '{}\n');
    const tool = await loadAgentRepoMove();
    expect((await tool.undoMove({ home, id: journalId })).failures.map((f) => f.code)).toEqual(['BOTH_PATHS_EXIST']);
    await forgotten(journalId);
    await ageHistories();
    try {
      const held = (await settled()).find((r) => r.journalId === journalId);
      expect(held?.settleProblem).toMatchObject({ reason: 'record-in-the-way', path: blocker });
      expect(await exists(path.join(blocker, 'other.jsonl'))).toBe(true);
      expect(await exists(path.join(historyOf(zSlug), 's1.jsonl'))).toBe(true);
      // Nothing was gathered: the held project still reads its accepted values where the journal shows them.
      expect(await projectService.getEffectivePermissionMode(y)).toBe('plan');

      await fs.rm(blocker, { recursive: true, force: true });
      resetForgottenMoveSettlesForTests();
      await letGo(journalId, [slug, zSlug]);
      expect(await exists(path.join(historyOf(slug), 's1.jsonl'))).toBe(true);
    } finally {
      await dropHistories([slug, zSlug]);
    }
  }, 60_000);

  it('(44) #35 ⑤: the records-only move of a settle is not undone from Hammoc — it would split the records from the folder again; its backup stays', async () => {
    await yWithRecords();
    await yHistories(false);
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    await partialUndo(journalId);
    await forgotten(journalId);
    try {
      await letGo(journalId, [slug, zSlug]);
      const service = await getProjectRelocationService();
      const [last] = await service.list({ projectSlug: zSlug });
      expect(last.journalId).not.toBe(journalId);
      // Listed as not undoable, and why — the same judgment as the undo's (RU-09.1.1 v2 #76).
      expect(last).toMatchObject({ undoable: false, notUndoableReason: 'records-only' });
      expect(await service.undo(last.journalId)).toMatchObject({ started: false, rejected: 'not-undoable', details: { code: 'RECORDS_ONLY' } });
      expect(await exists(path.join(path.dirname(journalFile(last.journalId)), 'backup'))).toBe(true);
      expect(await exists(path.join(historyOf(zSlug), 's1.jsonl'))).toBe(true);
    } finally {
      await dropHistories([slug, zSlug]);
    }
  }, 60_000);

  it('(45) #35 ②: a settle started inside the schedule ledger\'s lock (a schedule tick) does not wait on it — the move stays held until the lock is free', async () => {
    await yWithRecords();
    await yHistories(false);
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    await partialUndo(journalId);
    await forgotten(journalId);
    await ageHistories();
    const service = await getProjectRelocationService();
    try {
      relocationGate.markUnfinished(journalId, slug, zSlug);
      const inside = await promptScheduleService.runWithLedgerLock(async () => {
        await service.refreshUnfinished();
        // Give the settle every chance to run as far as it can meanwhile.
        await new Promise((r) => setTimeout(r, 300));
        const named: string[] = [];
        for (const s of [slug, zSlug]) {
          const index = await fs.readFile(path.join(historyOf(s), 'sessions-index.json'), 'utf-8').catch(() => null);
          if (index) named.push(path.resolve((JSON.parse(index) as { originalPath: string }).originalPath));
        }
        return { held: relocationGate.isUnfinishedSlug(zSlug), named };
      });
      // The records-only move waits for the lock: inside it nothing was rewritten and both slugs stay deferred.
      expect(inside).toEqual({ held: true, named: [path.resolve(y)] });
      await letGo(journalId, [slug, zSlug]);
      expect(relocationGate.isUnfinishedSlug(zSlug)).toBe(false);
      expect(JSON.parse(await fs.readFile(path.join(historyOf(zSlug), 'sessions-index.json'), 'utf-8')).originalPath).toBe(z);
    } finally {
      await dropHistories([slug, zSlug]);
    }
  }, 60_000);

  // ── verify37 (new-C · new-D · new-E) ──

  it.each([
    ['cut off by a stop of the server', (j: { status: string; meta: Record<string, unknown> }) => Object.assign(j, { status: 'in-progress' }, { meta: { ...j.meta, pid: 2_147_483_000 } })],
    ['its rollback left incomplete', (j: { status: string }) => Object.assign(j, { status: 'rollback-incomplete' })],
  ])('(46) new-C: the records-only move of a settle %s is undone from Hammoc — then the settle runs again and every hold lifts', async (_shape, unfinish) => {
    await yWithRecords();
    await yHistories(false);
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    await partialUndo(journalId);
    await forgotten(journalId);
    const service = await getProjectRelocationService();
    try {
      await letGo(journalId, [slug, zSlug]);
      const [own] = await service.list({ projectSlug: zSlug });
      expect(own.journalId).not.toBe(journalId);
      // As if Hammoc stopped while the settle's records-only move ran: neither move is finished.
      await editJournal(own.journalId, unfinish as (j: unknown) => void);
      await editJournal(journalId, (j) => {
        delete (j as Record<string, unknown>).hammocSettledAt;
      });
      await service.detectUnfinishedOnBoot();
      const held = await settled();
      expect(held.map((r) => r.journalId)).toEqual(expect.arrayContaining([journalId, own.journalId]));
      expect(held.find((r) => r.journalId === journalId)?.settleProblem).toMatchObject({ reason: 'busy', code: 'unfinished-relocation' });
      // Unfinished, the records-only move is undone as any is — listed undoable (#76).
      const listedOwn = (await service.list({})).find((r) => r.journalId === own.journalId);
      expect(listedOwn).toMatchObject({ undoable: true });
      expect(listedOwn?.notUndoableReason).toBeUndefined();

      await hammocUndo(own.journalId);
      // Back where the gather left them: the project folder's slug-named records stay its own.
      expect(path.resolve((await ownerOf(guardedBaselineService.dirFor(z))).path)).toBe(path.resolve(z));
      // Tried again at the next look — no wait for the retry.
      await letGo(journalId, [slug, zSlug]);
      expect((await service.list({ state: 'unfinished' })).map((r) => r.journalId)).not.toContain(own.journalId);
      expect((await listed(z)).map((p) => p.projectSlug)).toEqual([zSlug]);
      expect(JSON.parse((await fs.readFile(path.join(historyOf(zSlug), 's1.jsonl'), 'utf-8')).trim()).cwd).toBe(z);
      expect(await projectService.getEffectivePermissionMode(z)).toBe('plan');
    } finally {
      await dropHistories([slug, zSlug]);
    }
  }, 60_000);

  it('(47) new-D: a settle that cannot go through yet never enters the relocation window — tried again and again, it blocks nothing', async () => {
    await yWithRecords();
    await yHistories(false);
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    await fs.mkdir(y, { recursive: true });
    const tool = await loadAgentRepoMove();
    expect((await tool.undoMove({ home, id: journalId })).failures.map((f) => f.code)).toEqual(['BOTH_PATHS_EXIST']);
    await forgotten(journalId);
    await ageHistories();
    const enter = vi.spyOn(relocationGate, 'enter');
    try {
      for (let i = 0; i < 3; i++) {
        resetForgottenMoveSettlesForTests(); // as the retry after a while
        const held = (await settled()).find((r) => r.journalId === journalId);
        expect(held?.settleProblem).toMatchObject({ reason: 'source-exists', path: y });
      }
      expect(enter).not.toHaveBeenCalled();

      await fs.rm(y, { recursive: true, force: true });
      resetForgottenMoveSettlesForTests();
      await letGo(journalId, [slug, zSlug]);
      expect(enter).toHaveBeenCalledTimes(1);
    } finally {
      await dropHistories([slug, zSlug]);
    }
  }, 60_000);

  it('(49) verify38 new-D: runner records at both slugs — a conflict the gathering leaves alone — keep the settle outside the window, nothing gathered', async () => {
    await yWithRecords();
    await yHistories(true);
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    await partialUndo(journalId);
    await forgotten(journalId);
    // A runner used at the moved folder since: records at its slug too.
    const past = new Date(Date.now() - 3_600_000);
    new CheckpointStore(zSlug, 'inst2').init({ scriptName: null, displayName: 'ad-hoc #2', createdAt: past.toISOString(), state: 'created', initialSource: 'return 2;' });
    await ageHistories();
    const records = [guardedBaselineService.dirFor(y), resolveMethodologyArchiveRoot(slug), localBackupDir(slug)];
    const owners = await Promise.all(records.map(ownerOf));
    const enter = vi.spyOn(relocationGate, 'enter');
    try {
      for (let i = 0; i < 3; i++) {
        resetForgottenMoveSettlesForTests(); // as the retry after a while
        const held = (await settled()).find((r) => r.journalId === journalId);
        expect(held?.settleProblem).toMatchObject({ reason: 'plan-failed', code: 'HAMMOC_RUNNER_DIR_CONFLICT' });
      }
      expect(enter).not.toHaveBeenCalled();
      expect(await Promise.all(records.map(ownerOf))).toEqual(owners);
      for (const dir of [guardedBaselineService.dirFor(z), resolveMethodologyArchiveRoot(zSlug), localBackupDir(zSlug)]) {
        expect(await exists(dir)).toBe(false);
      }

      sharedScriptRunnerRegistry.unloadProject(zSlug);
      await fs.rm(path.join(home, '.hammoc', 'script-runner', zSlug), { recursive: true, force: true });
      resetForgottenMoveSettlesForTests();
      await letGo(journalId, [slug, zSlug]);
      expect(enter).toHaveBeenCalledTimes(1);
      expect(await exists(runnerMeta(zSlug))).toBe(true);
    } finally {
      await dropHistories([slug, zSlug]);
    }
  }, 60_000);

  it('(48) new-E: the project\'s newer conversations at its folder\'s slug are merged with the old ones — not a history in the way', async () => {
    await yWithRecords();
    await yHistories(false);
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    await partialUndo(journalId);
    await forgotten(journalId);
    // The Claude CLI used at the folder since: a new conversation at its slug.
    await write(path.join(historyOf(zSlug), 's9.jsonl'), `${JSON.stringify({ type: 'user', cwd: z, sessionId: 's9' })}\n`);
    try {
      await letGo(journalId, [slug, zSlug]);
      expect(await exists(historyOf(slug))).toBe(false);
      expect(await exists(path.join(historyOf(zSlug), 's9.jsonl'))).toBe(true);
      expect(JSON.parse((await fs.readFile(path.join(historyOf(zSlug), 's1.jsonl'), 'utf-8')).trim()).cwd).toBe(z);
      expect((await listed(z)).map((p) => p.projectSlug)).toEqual([zSlug]);
    } finally {
      await dropHistories([slug, zSlug]);
    }
  }, 60_000);

  // ── verify40 (#36 · #37) ──

  const MARKER = '.bmad-current-session';

  it('(50) verify40 #36: Hammoc used at both sides — the legacy session markers do not refuse the merge, the settle ends at once', async () => {
    await yWithRecords();
    await yHistories(false);
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    await partialUndo(journalId);
    await forgotten(journalId);
    // Older Hammoc wrote each side's conversation id; a conversation at the folder since.
    await write(path.join(historyOf(zSlug), 's9.jsonl'), `${JSON.stringify({ type: 'user', cwd: z, sessionId: 's9' })}\n`);
    await write(path.join(historyOf(zSlug), MARKER), 's9');
    await write(path.join(historyOf(slug), MARKER), 's1');
    try {
      await letGo(journalId, [slug, zSlug]);
      expect(await exists(historyOf(slug))).toBe(false);
      expect(await exists(path.join(historyOf(zSlug), 's1.jsonl'))).toBe(true);
      expect(await exists(path.join(historyOf(zSlug), 's9.jsonl'))).toBe(true);
      expect(await exists(path.join(historyOf(zSlug), MARKER))).toBe(false);
      expect((await listed(z)).map((p) => p.projectSlug)).toEqual([zSlug]);
    } finally {
      await dropHistories([slug, zSlug]);
    }
  }, 60_000);

  it('(51) verify40 #36: a person\'s file of the same name on both sides still refuses — said in the code, with its path', async () => {
    await yWithRecords();
    await yHistories(false);
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    await partialUndo(journalId);
    await forgotten(journalId);
    await write(path.join(historyOf(zSlug), 's9.jsonl'), `${JSON.stringify({ type: 'user', cwd: z, sessionId: 's9' })}\n`);
    await write(path.join(historyOf(zSlug), 'memory', 'notes.md'), 'at z\n');
    await write(path.join(historyOf(slug), 'memory', 'notes.md'), 'at y\n');
    await ageHistories();
    try {
      const held = (await settled()).find((r) => r.journalId === journalId);
      expect(held?.settleProblem).toMatchObject({ reason: 'plan-failed', code: 'CLAUDE_MERGE_CONFLICT', path: path.join(historyOf(slug), 'memory', 'notes.md') });
    } finally {
      await dropHistories([slug, zSlug]);
    }
  }, 60_000);

  it('(52) verify40 #37: the settle closes a resident engine, which writes its transcript as it goes — the settle still ends at once; an outside write keeps it held', async () => {
    await yWithRecords();
    await yHistories(false);
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    await partialUndo(journalId);
    await forgotten(journalId);
    const service = await getProjectRelocationService();
    const deps = (service as unknown as { deps: RelocationDeps }).deps;
    const recycle = deps.recycleEngines;
    // The conversation s1's engine was resident: closing it writes its last line to s1.jsonl.
    deps.recycleEngines = async () => {
      await fs.appendFile(path.join(historyOf(slug), 's1.jsonl'), `${JSON.stringify({ type: 'cost-state', cwd: y, sessionId: 's1' })}\n`);
      return { recycled: ['s1'], skipped: [] };
    };
    try {
      // An agent outside Hammoc wrote another conversation of the project a moment ago.
      await ageHistories();
      await write(path.join(historyOf(slug), 'cli.jsonl'), `${JSON.stringify({ type: 'user', cwd: y, sessionId: 'cli' })}\n`);
      const held = (await settled()).find((r) => r.journalId === journalId);
      expect(held?.settleProblem).toMatchObject({ reason: 'plan-failed', code: 'RECENT_SESSION_WRITE' });
      expect(held?.settleProblem?.message).not.toContain('--force');

      resetForgottenMoveSettlesForTests(); // as the retry after a while — the outside write is old by then
      await letGo(journalId, [slug, zSlug]);
      expect(JSON.parse((await fs.readFile(path.join(historyOf(zSlug), 's1.jsonl'), 'utf-8')).split('\n')[0]).cwd).toBe(z);
    } finally {
      deps.recycleEngines = recycle;
      await dropHistories([slug, zSlug]);
    }
  }, 60_000);

  it('(53) verify40 #37: the settle tried again right after its cut-off records-only move is undone does not wait for the undo\'s rewrites to age', async () => {
    await yWithRecords();
    await yHistories(false);
    const journalId = await hammocMove(y, z);
    const zSlug = encodeClaudeProjectSlug(z);
    await partialUndo(journalId);
    await forgotten(journalId);
    const service = await getProjectRelocationService();
    try {
      await letGo(journalId, [slug, zSlug]);
      const [own] = await service.list({ projectSlug: zSlug });
      // The conversation went on at the folder since (a while ago): the undo keeps that line and
      // rewrites the paths back, so the transcript is written as the undo runs — not restored as it was.
      const transcript = path.join(historyOf(zSlug), 's1.jsonl');
      await fs.appendFile(transcript, `${JSON.stringify({ type: 'assistant', cwd: z, sessionId: 's1' })}\n`);
      await ageHistories();
      await editJournal(own.journalId, (j) => Object.assign(j, { status: 'rollback-incomplete' }));
      await editJournal(journalId, (j) => {
        delete (j as Record<string, unknown>).hammocSettledAt;
      });
      await service.detectUnfinishedOnBoot();
      await settled();

      await hammocUndo(own.journalId);
      // No aging: the undo has just rewritten the transcripts.
      expect((await settled()).map((r) => r.journalId)).not.toContain(journalId);
      expect((await listed(z)).map((p) => p.projectSlug)).toEqual([zSlug]);
    } finally {
      await dropHistories([slug, zSlug]);
    }
  }, 60_000);
});

describe('verify40 #36 — a move to a path whose conversation history Hammoc left behind', () => {
  it('(54) both histories hold the legacy session marker — the move merges them', async () => {
    const ySlugDir = path.join(projectService.getClaudeProjectsDir(), slug);
    const zSlugDir = path.join(projectService.getClaudeProjectsDir(), encodeClaudeProjectSlug(z));
    const past = new Date(Date.now() - 3_600_000);
    await projectService.createProject({ path: y, methodology: 'none' });
    await write(path.join(ySlugDir, 's1.jsonl'), `${JSON.stringify({ type: 'user', cwd: y, sessionId: 's1' })}\n`);
    await write(path.join(ySlugDir, '.bmad-current-session'), 's1');
    // An earlier project at z, its folder gone since: its history and marker are left.
    await write(path.join(zSlugDir, 'old.jsonl'), `${JSON.stringify({ type: 'user', cwd: z, sessionId: 'old' })}\n`);
    await write(path.join(zSlugDir, '.bmad-current-session'), 'old');
    for (const f of [path.join(ySlugDir, 's1.jsonl'), path.join(zSlugDir, 'old.jsonl')]) await fs.utimes(f, past, past);
    await hammocMove(y, z);
    expect(await exists(path.join(zSlugDir, 's1.jsonl'))).toBe(true);
    expect(await exists(path.join(zSlugDir, 'old.jsonl'))).toBe(true);
    expect(await exists(path.join(zSlugDir, '.bmad-current-session'))).toBe(false);
  }, 60_000);

  // verify70 new-A: 1.9.0 on POSIX dropped the leading hyphen and kept one folder per spelling of the
  // path, each with its own marker; the tool finds them by the path their index holds and merges them.
  it.skipIf(process.platform === 'win32')('(55) a project 1.9.0 knew by its real path and two links — the markers do not refuse the preview', async () => {
    const projects = projectService.getClaudeProjectsDir();
    const links = [path.join(base, 'repos', 'link-a'), path.join(base, 'repos', 'link-b')];
    const engineDir = path.join(projects, slug);
    const past = new Date(Date.now() - 3_600_000);
    await projectService.createProject({ path: y, methodology: 'none' });
    for (const link of links) await fs.symlink(y, link);
    await write(path.join(engineDir, 's1.jsonl'), `${JSON.stringify({ type: 'user', cwd: y, sessionId: 's1' })}\n`);
    await fs.utimes(path.join(engineDir, 's1.jsonl'), past, past);
    const folders = [y, ...links].map((p) => ({ p, dir: path.join(projects, p.replace(/[^a-zA-Z0-9-]/g, '-').replace(/^-/, '')) }));
    for (const { p, dir } of folders) {
      await write(path.join(dir, 'sessions-index.json'), { originalPath: p, entries: [] });
      await write(path.join(dir, '.bmad-current-session'), `session-of-${p}`);
    }
    try {
      const service = await getProjectRelocationService();
      const planned = await service.plan(slug, z);
      expect(planned.rejected).toBeUndefined();
      expect(planned.plan).toBeDefined();
      for (const { dir } of folders) expect(await exists(path.join(dir, '.bmad-current-session'))).toBe(false);
    } finally {
      for (const dir of [engineDir, ...folders.map((f) => f.dir)]) await fs.rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
