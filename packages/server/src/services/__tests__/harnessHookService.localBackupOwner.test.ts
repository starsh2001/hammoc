/**
 * RU-10.1.2 v2 verify16 new-A — a project's turned-off local items folder
 * (`~/.claude/local-disabled/<slug>/`) whose owner record cannot be read is not known to be the
 * project's: the project that takes the slug (moved there by Hammoc, or created there) lists none
 * of its hooks or MCP servers, cannot turn them on, and turns none of its own into it. One rule
 * for the three slug-named records (RU-09.1.1 v2 #33): such a folder is neither used, moved nor
 * set aside. A folder from before owner records (no `owner.json`) stays the project's.
 *
 * Real tool, real services. Everything lives in the suite's sandbox home (vitest.setup.ts).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { LINT_RULE_IDS, type UserPreferences } from '@hammoc/shared';

vi.mock('../../handlers/websocket.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../handlers/websocket.js')>()),
  getIO: () => ({ to: () => ({ emit: () => {} }) }),
}));

const home = os.homedir(); // the per-worker sandbox
process.env.CODEX_HOME = path.join(home, '.codex');
delete process.env.HAMMOC_HOME_OVERRIDE;
delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
delete process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE;

const { projectService } = await import('../projectService.js');
const { harnessHookService, resolveSourceLocation: resolveHookSource } = await import('../harnessHookService.js');
const { harnessMcpService, resolveSourceLocation: resolveMcpSource } = await import('../harnessMcpService.js');
const { harnessLintService } = await import('../harnessLintService.js');
const { guardedBaselineService } = await import('../guardedBaselineService.js');
const { preferencesService } = await import('../preferencesService.js');
const { getProjectRelocationService } = await import('../projectRelocationService.js');
const { relocationGate } = await import('../projectRelocationGate.js');
const { resetForgottenMoveSettlesForTests } = await import('../../utils/slugRecordAside.js');
const { encodeClaudeProjectSlug } = await import('../../utils/claudeProjectSlug.js');
const { engineProjectKey, getEngineConfigPath, localBackupDir, resolveMethodologyArchiveRoot } = await import('../../utils/harnessPaths.js');
const { default: harnessRoutes } = await import('../../routes/harness.js');

let base: string;
let p: string; // the path whose slug folder's owner record is broken
let y: string; // a project elsewhere, moved to `p`
let q: string; // where the project at `p` moves on to
let slug: string;

const read = (f: string) => fs.readFile(f, 'utf-8').catch(() => null);
const hooksFile = () => path.join(localBackupDir(slug), 'hooks.disabled.json');
const mcpFile = () => path.join(localBackupDir(slug), 'mcp.disabled.json');
const ownerFile = () => path.join(localBackupDir(slug), 'owner.json');

async function write(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf-8');
}

/** The fields of the engine config these tests read and write. */
interface EngineConfig {
  projects?: Record<string, { mcpServers?: Record<string, unknown> }>;
  [key: string]: unknown;
}

async function engineConfig(): Promise<EngineConfig> {
  return JSON.parse((await read(getEngineConfigPath())) ?? '{}');
}

async function setLocalMcp(projectPath: string, servers: Record<string, unknown>): Promise<void> {
  const cfg = await engineConfig();
  cfg.projects = { ...(cfg.projects ?? {}), [engineProjectKey(projectPath)]: { mcpServers: servers } };
  await write(getEngineConfigPath(), cfg);
}

async function withLocalHook(projectPath: string, command: string): Promise<void> {
  await write(path.join(projectPath, '.gitignore'), '**/.claude/**/*.local.*\n');
  await write(path.join(projectPath, '.claude', 'settings.local.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } });
}

/**
 * The project at `p` turns a local Stop hook and a local MCP server off. `broken`: it then left
 * (unregistered, its folder gone) — its turned-off items stay at the slug — and the folder's owner
 * record broke (a partial restore, an outside edit). `absent`: it stays, and its folder has no owner
 * record (one from before owner records — what an upgrade meets).
 */
async function leftAtSlug(owner: 'broken' | 'absent'): Promise<void> {
  await projectService.createProject({ path: p, methodology: 'none' });
  await withLocalHook(p, 'echo OLD-HOOK');
  await setLocalMcp(p, { 'old-mcp': { command: 'old-mcp' } });
  const list = await harnessHookService.listCards(slug);
  const on = list.cardsByEvent.Stop[0];
  await harnessHookService.updateHook(on, { enabled: false, expectedMtime: on.mtime, expectedBackupMtime: list.backupMtimeByScope.local });
  await harnessMcpService.updateServer(await resolveMcpSource({ scope: 'local', name: 'old-mcp', projectSlug: slug }), 'old-mcp', { enabled: false });
  expect(await read(hooksFile())).toContain('echo OLD-HOOK');
  expect(await read(mcpFile())).toContain('old-mcp');
  if (owner === 'absent') {
    await fs.rm(ownerFile(), { force: true });
    return;
  }
  expect(await projectService.deleteProject(slug, false)).toMatchObject({ projectFilesDeleted: false });
  await fs.rm(p, { recursive: true, force: true });
  await setLocalMcp(p, {});
  await fs.writeFile(ownerFile(), '{"version":1,"pa', 'utf-8');
}

async function hammocMove(from: string, to: string): Promise<void> {
  const service = await getProjectRelocationService();
  const preview = await service.plan(encodeClaudeProjectSlug(from), to);
  expect(preview).toMatchObject({ plan: { canApply: true, blockers: [] } });
  const started = await service.apply(encodeClaudeProjectSlug(from), { to });
  expect(started).toMatchObject({ started: true });
  expect((await service.waitFor(started.relocationId!, 60_000))?.status).toBe('succeeded');
}

/** What the hook and MCP panels show of the folder at `s`'s slug for project `s`. */
async function panels(s: string) {
  const hooks = await harnessHookService.listCards(s);
  const mcps = await harnessMcpService.listCards(s);
  return {
    oldHook: (hooks.cardsByEvent.Stop ?? []).filter((c) => c.config.type === 'command' && c.config.command === 'echo OLD-HOOK'),
    localBackupMtime: hooks.backupMtimeByScope.local,
    hookNotice: hooks.localBackupNotOwned ?? null,
    hookMalformed: hooks.malformed.filter((m) => path.basename(m.absoluteFile) === 'owner.json'),
    oldMcp: mcps.cards.filter((c) => c.name === 'old-mcp'),
    mcpNotice: mcps.localBackupNotOwned ?? null,
    mcpMalformed: mcps.malformed.filter((m) => path.basename(m.absoluteFile) === 'owner.json'),
  };
}

/** The foreign folder and the project's own local files stay byte for byte. */
async function snapshot() {
  return {
    hooks: await read(hooksFile()),
    mcp: await read(mcpFile()),
    owner: await read(ownerFile()),
    localSettings: await read(path.join(p, '.claude', 'settings.local.json')),
    localMcp: (await engineConfig()).projects?.[engineProjectKey(p)] ?? null,
  };
}

async function expectNotListed(s: string): Promise<void> {
  const seen = await panels(s);
  expect(seen.oldHook).toEqual([]);
  expect(seen.localBackupMtime).toBeUndefined();
  expect(seen.oldMcp).toEqual([]);
  // The panels name the owner record to repair instead — a fact of its own, not an invalid
  // config line (RU-10.1.2 v2 #29: the "invalid config" list and the lint's parse errors).
  expect(seen.hookNotice).toEqual({ ownerFile: ownerFile(), holder: 'unknown' });
  expect(seen.mcpNotice).toEqual({ ownerFile: ownerFile(), holder: 'unknown' });
  expect(seen.hookMalformed).toEqual([]);
  expect(seen.mcpMalformed).toEqual([]);
  const lint = await harnessLintService.evaluate({
    scope: 'project',
    projectSlug: s,
    rulePreferences: Object.fromEntries(LINT_RULE_IDS.map((id) => [id, true])) as never,
  });
  expect(lint.issues.filter((i) => i.ruleId === 'parse/yaml-json-error')).toEqual([]);
}

async function expectNoUse(): Promise<void> {
  const before = await snapshot();
  // A request naming the foreign items directly is refused before any file changes.
  const hookAt = await resolveHookSource({ scope: 'local', event: 'Stop', groupIndex: 0, hookIndex: 0, projectSlug: slug, disabledByBackup: true });
  await expect(harnessHookService.updateHook(hookAt, { enabled: true })).rejects.toMatchObject({ code: 'HARNESS_RECORD_HELD' });
  const mcpAt = { scope: 'local' as const, absoluteFile: mcpFile(), projectSlug: slug, sourceFileKind: 'mcp.json' as const };
  await expect(harnessMcpService.updateServer(mcpAt, 'old-mcp', { enabled: true })).rejects.toMatchObject({ code: 'HARNESS_RECORD_HELD' });
  expect(await snapshot()).toEqual(before);

  // Nor is one of the project's own turned off into it.
  await withLocalHook(p, 'echo OWN-LOCAL');
  await setLocalMcp(p, { 'own-mcp': { command: 'own-mcp' } });
  const own = await snapshot();
  const list = await harnessHookService.listCards(slug);
  const on = list.cardsByEvent.Stop.find((c) => c.config.type === 'command' && c.config.command === 'echo OWN-LOCAL')!;
  expect(on).toMatchObject({ scope: 'local', disabledByBackup: false });
  await expect(harnessHookService.updateHook(on, { enabled: false, expectedMtime: on.mtime, expectedBackupMtime: list.backupMtimeByScope.local }))
    .rejects.toMatchObject({ code: 'HARNESS_RECORD_HELD' });
  const ownMcp = await resolveMcpSource({ scope: 'local', name: 'own-mcp', projectSlug: slug });
  await expect(harnessMcpService.updateServer(ownMcp, 'own-mcp', { enabled: false })).rejects.toMatchObject({ code: 'HARNESS_RECORD_HELD' });
  expect(await snapshot()).toEqual(own);
  expect(own.hooks).not.toContain('OWN-LOCAL');
  // The folder is not set aside either.
  expect(own.owner).toBe('{"version":1,"pa');
}

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'v16-owner-')));
  p = path.join(base, 'repos', 'app-p');
  y = path.join(base, 'elsewhere', 'app-y');
  q = path.join(base, 'moved', 'app-q');
  await fs.mkdir(path.dirname(q), { recursive: true });
  slug = encodeClaudeProjectSlug(p);
  vi.spyOn(preferencesService, 'getEffectivePreferences').mockResolvedValue({ permissionMode: 'acceptEdits' } as UserPreferences);
  relocationGate.resetForTests();
  resetForgottenMoveSettlesForTests();
});

afterEach(async () => {
  vi.restoreAllMocks();
  relocationGate.resetForTests();
  for (const at of [p, y, q]) {
    const s = encodeClaudeProjectSlug(at);
    for (const dir of [path.join(projectService.getClaudeProjectsDir(), s), guardedBaselineService.dirFor(at), resolveMethodologyArchiveRoot(s), localBackupDir(s)]) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
  await fs.rm(getEngineConfigPath(), { force: true });
  await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('verify16 new-A — a turned-off local items folder whose owner record cannot be read', () => {
  it('a project created at the slug lists none of its items, turns none on and turns none of its own into it', async () => {
    await leftAtSlug('broken');
    await projectService.createProject({ path: p, methodology: 'none' });
    expect(await read(ownerFile())).toBe('{"version":1,"pa'); // kept, not set aside
    await expectNotListed(slug);
    await expectNoUse();
  }, 60_000);

  it('a project Hammoc moves to the slug does the same — and moved on, it still uses none of them', async () => {
    await leftAtSlug('broken');
    await projectService.createProject({ path: y, methodology: 'none' });
    await hammocMove(y, p);
    expect(await read(ownerFile())).toBe('{"version":1,"pa');
    await expectNotListed(slug);
    await expectNoUse();

    // Moved on, the folder may travel with it (the bundled tool's records move) — still not its own.
    await hammocMove(p, q);
    const seen = await panels(encodeClaudeProjectSlug(q));
    expect(seen.oldHook).toEqual([]);
    expect(seen.oldMcp).toEqual([]);
  }, 120_000);

  it('the refusal names the owner record to repair, not an unfinished move', async () => {
    await leftAtSlug('broken');
    await projectService.createProject({ path: p, methodology: 'none' });
    await withLocalHook(p, 'echo OWN-LOCAL');
    const app = express();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => { req.t = (key: string) => key; next(); });
    app.use(express.json());
    app.use('/api/harness', harnessRoutes);
    const list = await harnessHookService.listCards(slug);
    const on = list.cardsByEvent.Stop.find((c) => c.config.type === 'command' && c.config.command === 'echo OWN-LOCAL')!;
    const res = await request(app)
      .put(`/api/harness/hooks/Stop/${on.groupIndex}/${on.hookIndex}`)
      .query({ scope: 'local', projectSlug: slug })
      .send({ enabled: false, expectedMtime: on.mtime });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'HARNESS_RECORD_HELD',
      message: 'harness.error.recordNotOwned',
      details: { cause: 'local-backup-not-owned', ownerFile: ownerFile() },
    });
  }, 60_000);

  it('control: a folder from before owner records (no owner.json) is still the project\'s', async () => {
    await leftAtSlug('absent');
    const seen = await panels(slug);
    expect(seen.oldHook).toHaveLength(1);
    expect(seen.oldMcp).toHaveLength(1);
    expect(seen.hookNotice).toBeNull();
    expect(seen.mcpNotice).toBeNull();
    const list = await harnessHookService.listCards(slug);
    const off = list.cardsByEvent.Stop.find((c) => c.config.type === 'command' && c.config.command === 'echo OLD-HOOK')!;
    await harnessHookService.updateHook(off, { enabled: true, expectedMtime: off.mtime });
    expect(await read(path.join(p, '.claude', 'settings.local.json'))).toContain('echo OLD-HOOK');
    await harnessMcpService.updateServer(await resolveMcpSource({ scope: 'local', name: 'old-mcp', projectSlug: slug }), 'old-mcp', { enabled: true });
    expect((await engineConfig()).projects![engineProjectKey(p)].mcpServers!['old-mcp']).toEqual({ command: 'old-mcp' });
  }, 60_000);
});
