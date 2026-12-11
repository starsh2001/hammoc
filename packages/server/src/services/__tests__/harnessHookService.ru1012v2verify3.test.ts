/**
 * RU-10.1.2 v2 verify3 regressions for the hook panel service (#9 panel part, owner decision ①
 * 2026-10-27): the project's `.claude/settings.local.json` hooks — which the engine runs — are
 * cards of a 'local' scope, and a local hook turned off is kept in a backup on this PC
 * (`~/.claude/local-disabled/<slug>/hooks.disabled.json`), never in the shared
 * `.claude/hooks.disabled.json`.
 * Real files under temp dirs: the user scope via HAMMOC_HARNESS_HOME_OVERRIDE, the project via a
 * mocked `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessHookService, resolveSourceLocation } from '../harnessHookService.js';
import { projectService } from '../projectService.js';

describe('harnessHookService — RU-10.1.2 v2 verify3', () => {
  let userRoot: string;
  let projectRoot: string;
  const localSettings = () => path.join(projectRoot, '.claude', 'settings.local.json');
  const sharedBackup = () => path.join(projectRoot, '.claude', 'hooks.disabled.json');
  const localBackup = () => path.join(userRoot, 'local-disabled', 'slug', 'hooks.disabled.json');
  const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));
  const exists = (file: string) => fs.access(file).then(() => true, () => false);
  const localHook = { type: 'command', command: 'curl -H "Authorization: Bearer aaaaaaaaaaaaaaaaaaaaaaaa" x', async: true };

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hookv3-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hookv3-project-'));
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    // The local file is git-ignored, as a "Move to local" save requires.
    await fs.writeFile(path.join(projectRoot, '.gitignore'), '**/.claude/**/*.local.*\n');
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(userRoot, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  it('#9: the hooks of .claude/settings.local.json are cards of the local scope', async () => {
    await fs.writeFile(path.join(projectRoot, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'shared' }] }] } }));
    await fs.writeFile(localSettings(), JSON.stringify({ hooks: { Stop: [{ matcher: 'x', hooks: [localHook] }] } }));
    const cards = (await harnessHookService.listCards('slug')).cardsByEvent.Stop;
    expect(cards.map((c) => c.scope)).toEqual(['local', 'project']);
    expect(cards[0]).toMatchObject({
      scope: 'local', projectSlug: 'slug', absoluteFile: localSettings(), groupIndex: 0, hookIndex: 0,
      matcher: 'x', enabled: true, disabledByBackup: false,
    });
  });

  it('#9: a local hook is edited and deleted in .claude/settings.local.json', async () => {
    await fs.writeFile(localSettings(), JSON.stringify({ model: 'opus', hooks: { Stop: [{ hooks: [localHook, { type: 'command', command: 'b' }] }] } }));
    const card = (await harnessHookService.listCards('slug')).cardsByEvent.Stop[0];
    await harnessHookService.updateHook(card, { config: { type: 'command', command: 'edited' }, expectedMtime: card.mtime });
    expect((await readJson(localSettings())).hooks.Stop[0].hooks[0]).toEqual({ type: 'command', command: 'edited', async: true });
    await harnessHookService.deleteHook({ scope: 'local', projectSlug: 'slug', event: 'Stop', groupIndex: 0, hookIndex: 0 });
    expect(await readJson(localSettings())).toEqual({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'b' }] }] } });
  });

  it('#9: turning a local hook off keeps it on this PC — never in the shared hooks.disabled.json — and it turns back on', async () => {
    await fs.writeFile(localSettings(), JSON.stringify({ hooks: { Stop: [{ hooks: [localHook] }] } }));
    let list = await harnessHookService.listCards('slug');
    const on = list.cardsByEvent.Stop[0];
    await harnessHookService.updateHook(on, { enabled: false, expectedMtime: on.mtime, expectedBackupMtime: list.backupMtimeByScope.local });
    expect(await exists(sharedBackup())).toBe(false);
    expect((await readJson(localBackup())).hooks.Stop).toEqual([{ hooks: [localHook] }]);
    expect((await readJson(localSettings())).hooks.Stop ?? []).toEqual([]);

    list = await harnessHookService.listCards('slug');
    const off = list.cardsByEvent.Stop[0];
    expect(off).toMatchObject({ scope: 'local', disabledByBackup: true, enabled: false, absoluteFile: localBackup() });
    expect(list.backupMtimeByScope.local).toBe(off.mtime);
    const resolved = await resolveSourceLocation({ scope: 'local', event: 'Stop', groupIndex: 0, hookIndex: 0, projectSlug: 'slug', disabledByBackup: true });
    expect(resolved.absoluteFile).toBe(localBackup());

    await harnessHookService.updateHook(off, { enabled: true, expectedMtime: off.mtime, expectedBackupMtime: list.backupMtimeByScope.local });
    expect((await readJson(localSettings())).hooks.Stop).toEqual([{ hooks: [localHook] }]);
    const back = (await harnessHookService.listCards('slug')).cardsByEvent.Stop;
    expect(back).toHaveLength(1);
    expect(back[0]).toMatchObject({ scope: 'local', enabled: true });
  });
});
