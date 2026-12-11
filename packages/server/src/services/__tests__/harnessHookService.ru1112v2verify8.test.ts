/**
 * RU-11.1.2 v2 #25 (owner answer ⓐ, verify8): the hook editor's "Delete hook" reaches a
 * turned-off hook too — it lives in the scope's backup file, and the delete removes it there
 * instead of the hook at the same position of the live settings file.
 * Real files under temp dirs: the user scope via HAMMOC_HARNESS_HOME_OVERRIDE, the project via a
 * mocked `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessHookService } from '../harnessHookService.js';
import { projectService } from '../projectService.js';

describe('harnessHookService — RU-11.1.2 v2 #25 delete a turned-off hook', () => {
  let userRoot: string;
  let projectRoot: string;
  const settings = () => path.join(projectRoot, '.claude', 'settings.json');
  const backup = () => path.join(projectRoot, '.claude', 'hooks.disabled.json');
  const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hookv8-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hookv8-project-'));
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(userRoot, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  it('deletes the turned-off hook from the backup file and leaves the live hook at the same position', async () => {
    await fs.writeFile(settings(), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'keep' }] }] } }));
    await fs.writeFile(backup(), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'off' }] }] } }));
    const off = (await harnessHookService.listCards('slug')).cardsByEvent.Stop.find((c) => c.disabledByBackup)!;
    expect(off).toMatchObject({ scope: 'project', groupIndex: 0, hookIndex: 0, config: { command: 'off' } });

    await harnessHookService.deleteHook({
      scope: 'project', projectSlug: 'slug', event: 'Stop', groupIndex: off.groupIndex, hookIndex: off.hookIndex,
      expectedMtime: off.mtime, expectedVersion: off.version, disabledByBackup: true,
    });

    expect((await readJson(backup())).hooks.Stop ?? []).toEqual([]);
    expect((await readJson(settings())).hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'keep' }] }]);
    const left = (await harnessHookService.listCards('slug')).cardsByEvent.Stop;
    expect(left.map((c) => c.config.command)).toEqual(['keep']);
  });

  it('a turned-off hook delete is guarded by the backup file as read', async () => {
    await fs.writeFile(backup(), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'off' }] }] } }));
    const off = (await harnessHookService.listCards('slug')).cardsByEvent.Stop[0];
    await fs.writeFile(backup(), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'changed' }] }] } }));
    await expect(harnessHookService.deleteHook({
      scope: 'project', projectSlug: 'slug', event: 'Stop', groupIndex: 0, hookIndex: 0,
      expectedMtime: off.mtime, expectedVersion: off.version, disabledByBackup: true,
    })).rejects.toMatchObject({ code: 'HARNESS_STALE_WRITE' });
    expect((await readJson(backup())).hooks.Stop[0].hooks[0].command).toBe('changed');
  });
});
