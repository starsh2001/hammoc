/**
 * RU-09.1.1 v2 #82 (verify88 new-C): a turned-off local folder whose last item was deleted holds
 * only empty backups and its owner record — nothing to carry. A relocation must not count it as
 * one to carry: with an earlier project's folder at the new slug that cannot be set aside (a broken
 * owner record), the move used to be refused with "the turned-off local items cannot be moved".
 *
 * Real tool, real services, the suite's sandbox home (vitest.setup.ts) — as slugRecords.verify20.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { UserPreferences } from '@hammoc/shared';

process.env.CODEX_HOME = path.join(os.homedir(), '.codex');
delete process.env.HAMMOC_HOME_OVERRIDE;
delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;

const { projectService } = await import('../projectService.js');
const { harnessHookService } = await import('../harnessHookService.js');
const { preferencesService } = await import('../preferencesService.js');
const { getProjectRelocationService } = await import('../projectRelocationService.js');
const { relocationGate } = await import('../projectRelocationGate.js');
const { resetForgottenMoveSettlesForTests } = await import('../../utils/slugRecordAside.js');
const { encodeClaudeProjectSlug } = await import('../../utils/claudeProjectSlug.js');
const { localBackupDir } = await import('../../utils/harnessPaths.js');
const { guardedBaselineService } = await import('../guardedBaselineService.js');

let base: string;
let from: string;
let to: string;

const exists = (p: string) => fs.access(p).then(() => true, () => false);

async function write(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf-8');
}

/** Register `p` with a local Stop hook and turn it off — kept in `~/.claude/local-disabled/<slug>`. */
async function withTurnedOffHook(p: string): Promise<void> {
  await projectService.createProject({ path: p, methodology: 'none' });
  await write(path.join(p, '.gitignore'), '**/.claude/**/*.local.*\n');
  await write(path.join(p, '.claude', 'settings.local.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } });
  const list = await harnessHookService.listCards(encodeClaudeProjectSlug(p));
  const on = list.cardsByEvent.Stop[0];
  await harnessHookService.updateHook(on, { enabled: false, expectedMtime: on.mtime, expectedBackupMtime: list.backupMtimeByScope.local });
}

/** Delete the project's only turned-off local hook — the folder stays with `{"hooks":{}}` and owner.json. */
async function deleteTurnedOffHook(p: string): Promise<void> {
  const slug = encodeClaudeProjectSlug(p);
  const off = (await harnessHookService.listCards(slug)).cardsByEvent.Stop.find((c) => c.disabledByBackup)!;
  await harnessHookService.deleteHook({ scope: 'local', projectSlug: slug, event: 'Stop', groupIndex: off.groupIndex, hookIndex: off.hookIndex, expectedMtime: off.mtime, disabledByBackup: true });
}

/** An earlier project's folder at `p`'s slug whose owner record cannot be read — it cannot be set aside. */
async function brokenArrival(p: string): Promise<string> {
  const dir = localBackupDir(encodeClaudeProjectSlug(p));
  await write(path.join(dir, 'owner.json'), '{"version":1,"pa');
  await write(path.join(dir, 'hooks.disabled.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo earlier' }] }] } });
  return dir;
}

const LOCAL_CONFLICT = 'HAMMOC_LOCAL_DISABLED_CONFLICT';

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'v88c-')));
  from = path.join(base, 'repos', 'appc');
  to = path.join(base, 'moved', 'destc');
  await fs.mkdir(path.dirname(to), { recursive: true });
  vi.spyOn(preferencesService, 'getEffectivePreferences').mockResolvedValue({ permissionMode: 'acceptEdits' } as UserPreferences);
  relocationGate.resetForTests();
  resetForgottenMoveSettlesForTests();
});

afterEach(async () => {
  vi.restoreAllMocks();
  relocationGate.resetForTests();
  for (const p of [from, to]) {
    const s = encodeClaudeProjectSlug(p);
    for (const dir of [path.join(projectService.getClaudeProjectsDir(), s), guardedBaselineService.dirFor(p), localBackupDir(s)]) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
  const root = path.dirname(localBackupDir(encodeClaudeProjectSlug(from)));
  for (const name of await fs.readdir(root).catch(() => [] as string[])) {
    if (name.startsWith('.')) await fs.rm(path.join(root, name), { recursive: true, force: true });
  }
  await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('RU-09.1.1 v2 #82 — an empty turned-off local folder is nothing to carry', () => {
  it('with every turned-off local item deleted, the move is not refused and the earlier folder stays', async () => {
    await withTurnedOffHook(from);
    await deleteTurnedOffHook(from);
    const own = localBackupDir(encodeClaudeProjectSlug(from));
    expect(await exists(own)).toBe(true); // the empty backup and the owner record are left behind
    const earlier = await brokenArrival(to);

    const service = await getProjectRelocationService();
    const preview = await service.plan(encodeClaudeProjectSlug(from), to);
    expect(preview.plan?.blockers.map((b) => b.code) ?? []).not.toContain(LOCAL_CONFLICT);
    expect(preview.plan?.canApply).toBe(true);
    expect(await exists(own)).toBe(false);

    const started = await service.apply(encodeClaudeProjectSlug(from), { to });
    expect(started).toMatchObject({ started: true });
    expect((await service.waitFor(started.relocationId!, 60_000))?.status).toBe('succeeded');
    expect(await fs.readFile(path.join(earlier, 'owner.json'), 'utf-8')).toBe('{"version":1,"pa');
  }, 60_000);

  it('a turned-off item still there keeps the refusal', async () => {
    await withTurnedOffHook(from);
    await brokenArrival(to);
    const service = await getProjectRelocationService();
    const preview = await service.plan(encodeClaudeProjectSlug(from), to);
    expect(preview.plan?.blockers.map((b) => b.code)).toContain(LOCAL_CONFLICT);
    expect(await exists(localBackupDir(encodeClaudeProjectSlug(from)))).toBe(true);
  }, 60_000);

  it('a backup the harness cannot read is kept and still refuses', async () => {
    await withTurnedOffHook(from);
    await deleteTurnedOffHook(from);
    const own = localBackupDir(encodeClaudeProjectSlug(from));
    await fs.writeFile(path.join(own, 'mcp.disabled.json'), '{ "mcpServers": ', 'utf-8');
    await brokenArrival(to);
    const service = await getProjectRelocationService();
    const preview = await service.plan(encodeClaudeProjectSlug(from), to);
    expect(preview.plan?.blockers.map((b) => b.code)).toContain(LOCAL_CONFLICT);
    expect(await fs.readFile(path.join(own, 'mcp.disabled.json'), 'utf-8')).toBe('{ "mcpServers": ');
  }, 60_000);
});
