/**
 * RU-11.1.2 v2 verify19 신규-A (verdict #41) regressions for the plugin panel service: a plugin
 * installed with `plugin install --scope local` for this project keeps its `enabledPlugins` in
 * this project's `.claude/settings.local.json`. When no settings file names the plugin any more
 * (Hammoc's own turn-off removed the key), the card's toggle still targets the local file and
 * turning it back on succeeds there — another project's local install stays refused.
 * The user scope is redirected via HAMMOC_HARNESS_HOME_OVERRIDE; the project root is a temp dir
 * behind a mocked `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { harnessPluginService } from '../harnessPluginService.js';
import { projectService } from '../projectService.js';

const KEY = 'p-loc@mkA';

describe('harnessPluginService — RU-11.1.2 v2 verify19 신규-A (local-scope install)', () => {
  let tmpHome: string;
  let tmpProject: string;
  const userSettings = () => path.join(tmpHome, 'settings.json');
  const projectSettings = () => path.join(tmpProject, '.claude', 'settings.json');
  const localSettings = () => path.join(tmpProject, '.claude', 'settings.local.json');
  const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));
  const exists = (file: string) => fs.access(file).then(() => true, () => false);
  const card = async () => (await harnessPluginService.listCards('slug')).cards[0];
  const catalog = (projectPath: string) => fs.writeFile(
    path.join(tmpHome, 'plugins', 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: { [KEY]: [{ scope: 'local', projectPath, installPath: path.join(tmpHome, 'plugins', 'cache', 'p'), version: '1' }] },
    }),
  );
  const toggle = (enabled: boolean, c: Awaited<ReturnType<typeof card>>) => harnessPluginService.toggleEnabled(
    { key: KEY, enabled, expectedMtime: c.settingsMtime, expectedVersion: c.settingsVersion, settingsScope: c.settingsScope },
    'slug',
  );

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv19loc-user-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv19loc-project-'));
    await fs.mkdir(path.join(tmpProject, '.claude'), { recursive: true });
    await fs.mkdir(path.join(tmpHome, 'plugins'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  it('turning a local install off in Hammoc and back on writes the local file both times', async () => {
    await catalog(tmpProject);
    await fs.writeFile(localSettings(), JSON.stringify({ enabledPlugins: { [KEY]: true } }));
    const on = await card();
    expect(on).toMatchObject({ scope: 'local', settingsScope: 'local', enabled: true });

    await toggle(false, on);
    expect((await readJson(localSettings())).enabledPlugins).toEqual({});

    // No file names the plugin now — the card still targets its install's file, the local one.
    const off = await card();
    expect(off).toMatchObject({ scope: 'local', settingsScope: 'local', enabled: false });

    await toggle(true, off);
    expect((await readJson(localSettings())).enabledPlugins).toEqual({ [KEY]: true });
    expect(await card()).toMatchObject({ settingsScope: 'local', enabled: true });
    expect(await exists(projectSettings())).toBe(false);
    expect(await exists(userSettings())).toBe(false);
  });

  it('a toggle that names no card writes this project\'s local install file', async () => {
    await catalog(tmpProject);
    expect(await harnessPluginService.toggleWrites({ key: KEY, enabled: true }, 'slug')).toEqual(['local']);
  });

  it('another project\'s local install is still refused', async () => {
    await catalog(path.join(tmpProject, '..', 'another-project'));
    const c = await card();
    expect(c).toMatchObject({ scope: 'local', settingsScope: 'user' });
    await expect(toggle(true, c)).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PLUGIN_SCOPE_DENIED.code });
    await expect(
      harnessPluginService.toggleEnabled({ key: KEY, enabled: true, settingsScope: 'local' }, 'slug'),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    await expect(harnessPluginService.toggleWrites({ key: KEY, enabled: true }, 'slug'))
      .rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PLUGIN_SCOPE_DENIED.code });
    expect(await exists(localSettings())).toBe(false);
  });
});
