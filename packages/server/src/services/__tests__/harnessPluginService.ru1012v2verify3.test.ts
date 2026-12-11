/**
 * RU-10.1.2 v2 verify3 regressions for the plugin panel service (#13, owner decision ①
 * 2026-10-27): a card shows the state the engine merges from the user, project and local
 * settings — per key, local over project over user (measured with the bundled CLI's
 * `plugin list --json`) — and its toggle writes the file whose value decides it.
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

const KEY = 'p@m';

describe('harnessPluginService — RU-10.1.2 v2 verify3', () => {
  let tmpHome: string;
  let tmpProject: string;
  const userSettings = () => path.join(tmpHome, 'settings.json');
  const projectSettings = () => path.join(tmpProject, '.claude', 'settings.json');
  const localSettings = () => path.join(tmpProject, '.claude', 'settings.local.json');
  const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));
  const write = (file: string, enabledPlugins: unknown) => fs.writeFile(file, JSON.stringify({ enabledPlugins }, null, 2));
  const card = async () => (await harnessPluginService.listCards('slug')).cards[0];

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv3-user-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv3-project-'));
    await fs.mkdir(path.join(tmpProject, '.claude'), { recursive: true });
    const catalog = path.join(tmpHome, 'plugins', 'installed_plugins.json');
    await fs.mkdir(path.dirname(catalog), { recursive: true });
    await fs.writeFile(catalog, JSON.stringify({
      version: 2,
      plugins: { [KEY]: [{ scope: 'user', installPath: path.join(tmpHome, 'plugins', 'cache', 'p'), version: '1' }] },
    }));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  it('#13: the project turning a user-enabled plugin off shows it off; the toggle turns it on in the project file', async () => {
    await write(userSettings(), { [KEY]: true });
    await write(projectSettings(), { [KEY]: false });
    const c = await card();
    expect(c).toMatchObject({ enabled: false, settingsScope: 'project' });
    await harnessPluginService.toggleEnabled({ key: KEY, enabled: true, expectedMtime: c.settingsMtime, expectedVersion: c.settingsVersion, settingsScope: c.settingsScope }, 'slug');
    expect((await readJson(projectSettings())).enabledPlugins).toEqual({ [KEY]: true });
    expect((await readJson(userSettings())).enabledPlugins).toEqual({ [KEY]: true });
    expect((await card()).enabled).toBe(true);
  });

  it('#13: a local value wins; turning it off where the user file still turns it on writes false', async () => {
    await write(userSettings(), { [KEY]: true });
    await write(localSettings(), { [KEY]: true });
    const c = await card();
    expect(c).toMatchObject({ enabled: true, settingsScope: 'local' });
    await harnessPluginService.toggleEnabled({ key: KEY, enabled: false, expectedMtime: c.settingsMtime, settingsScope: 'local' }, 'slug');
    expect((await readJson(localSettings())).enabledPlugins).toEqual({ [KEY]: false });
    expect(await card()).toMatchObject({ enabled: false, settingsScope: 'local' });
  });

  it('#13: turning a local value off where the project already turns it off just removes the key', async () => {
    await write(userSettings(), { [KEY]: true });
    await write(projectSettings(), { [KEY]: false });
    await write(localSettings(), { [KEY]: true });
    const c = await card();
    expect(c).toMatchObject({ enabled: true, settingsScope: 'local' });
    await harnessPluginService.toggleEnabled({ key: KEY, enabled: false, expectedMtime: c.settingsMtime, settingsScope: 'local' }, 'slug');
    expect((await readJson(localSettings())).enabledPlugins).toEqual({});
    expect(await card()).toMatchObject({ enabled: false, settingsScope: 'project' });
  });

  it('#13: a list-format file cannot say false — the file below that turns it on is turned off too', async () => {
    await write(userSettings(), { [KEY]: true });
    await write(projectSettings(), [KEY]);
    const c = await card();
    expect(c).toMatchObject({ enabled: true, settingsScope: 'project' });
    await harnessPluginService.toggleEnabled({ key: KEY, enabled: false, expectedMtime: c.settingsMtime, settingsScope: 'project' }, 'slug');
    expect((await readJson(projectSettings())).enabledPlugins).toEqual([]);
    expect((await readJson(userSettings())).enabledPlugins).toEqual({});
    expect((await card()).enabled).toBe(false);
  });

  it('#13: turning off the only file that names the plugin removes the key', async () => {
    await write(userSettings(), { [KEY]: true });
    const c = await card();
    await harnessPluginService.toggleEnabled({ key: KEY, enabled: false, expectedMtime: c.settingsMtime, settingsScope: c.settingsScope }, 'slug');
    expect((await readJson(userSettings())).enabledPlugins).toEqual({});
  });

  it('#13: a card naming a layer that no longer decides is out of date', async () => {
    await write(userSettings(), { [KEY]: true });
    const c = await card();
    expect(c.settingsScope).toBe('user');
    await write(projectSettings(), { [KEY]: false });
    await expect(
      harnessPluginService.toggleEnabled({ key: KEY, enabled: false, expectedMtime: c.settingsMtime, settingsScope: 'user' }, 'slug'),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect((await readJson(userSettings())).enabledPlugins).toEqual({ [KEY]: true });
  });

  it('#13: the MCP and hook panels see the merged state too', async () => {
    await write(userSettings(), { [KEY]: true });
    await write(localSettings(), { [KEY]: false });
    const isOn = await harnessPluginService.enabledResolver('slug');
    expect(isOn(KEY, { scope: 'user', installPath: 'x' } as never)).toBe(false);
  });
  it('RU-05.4 v2 verify6 #11: toggleWrites names the files the toggle writes, the deciding one first', async () => {
    await write(userSettings(), { [KEY]: true });
    await write(localSettings(), { [KEY]: true });
    expect(await harnessPluginService.toggleWrites({ key: KEY, enabled: false }, 'slug')).toEqual(['local']);
    expect(await harnessPluginService.toggleWrites({ key: KEY, enabled: true }, 'slug')).toEqual(['local']);
    // A list-format local file cannot say false: turning off writes the user file too.
    await write(localSettings(), [KEY]);
    expect(await harnessPluginService.toggleWrites({ key: KEY, enabled: false }, 'slug')).toEqual(['local', 'user']);
    expect(await harnessPluginService.toggleWrites({ key: KEY, enabled: true }, 'slug')).toEqual(['local']);
    await harnessPluginService.toggleEnabled({ key: KEY, enabled: false }, 'slug');
    expect((await readJson(localSettings())).enabledPlugins).toEqual([]);
    expect((await readJson(userSettings())).enabledPlugins).toEqual({});
    await expect(harnessPluginService.toggleWrites({ key: 'nope@m', enabled: true }, 'slug')).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PLUGIN_NOT_FOUND.code });
  });
});
