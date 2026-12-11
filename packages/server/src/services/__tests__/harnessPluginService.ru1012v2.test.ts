/**
 * RU-10.1.2 v2 verdict regressions for the plugin panel service (#10 #11 #12 #14).
 * The user scope is redirected via HAMMOC_HARNESS_HOME_OVERRIDE; the project root is a temp dir
 * behind a mocked `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessPluginService } from '../harnessPluginService.js';
import { projectService } from '../projectService.js';
import { contentVersion } from '../../utils/contentVersion.js';

const KEY = 'p@m';

describe('harnessPluginService — RU-10.1.2 v2', () => {
  let tmpHome: string;
  let tmpProject: string;
  const userSettings = () => path.join(tmpHome, 'settings.json');
  const projectSettings = () => path.join(tmpProject, '.claude', 'settings.json');
  const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));

  async function writeCatalog(entries: Array<Record<string, unknown>>): Promise<void> {
    const file = path.join(tmpHome, 'plugins', 'installed_plugins.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({
      version: 2,
      plugins: { [KEY]: entries.map((e) => ({ installPath: path.join(tmpHome, 'plugins', 'cache', 'p'), version: '1', ...e })) },
    }));
  }

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'plug1012-user-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'plug1012-project-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  it('#11: a settings file with a BOM is read; a blank one is no settings (comments: v2 #18 \u2014 the engine skips the file)', async () => {
    await writeCatalog([{ scope: 'user' }]);
    await fs.writeFile(userSettings(), '\uFEFF{\n  "enabledPlugins": { "p@m": true }\n}\n');
    expect((await harnessPluginService.listCards()).cards[0]).toMatchObject({ key: KEY, enabled: true });
    await fs.writeFile(userSettings(), '');
    expect((await harnessPluginService.listCards()).cards[0]).toMatchObject({ key: KEY, enabled: false });
  });

  it('#12: the switch on the user card of a plugin installed for the user and this project writes the user file', async () => {
    await writeCatalog([{ scope: 'user' }, { scope: 'project', projectPath: tmpProject }]);
    await fs.writeFile(userSettings(), JSON.stringify({ enabledPlugins: {} }, null, 2));
    await fs.mkdir(path.dirname(projectSettings()), { recursive: true });
    await fs.writeFile(projectSettings(), JSON.stringify({ enabledPlugins: {} }, null, 2));

    const { cards } = await harnessPluginService.listCards('slug');
    const userCard = cards.find((c) => c.settingsScope === 'user')!;
    expect(cards.map((c) => c.settingsScope).sort()).toEqual(['project', 'user']);

    await harnessPluginService.toggleEnabled(
      { key: KEY, enabled: true, expectedMtime: userCard.settingsMtime, settingsScope: 'user' },
      'slug',
    );
    expect((await readJson(userSettings())).enabledPlugins).toEqual({ [KEY]: true });
    expect((await readJson(projectSettings())).enabledPlugins).toEqual({});
  });

  it('#12: without the card scope the project file still wins', async () => {
    await writeCatalog([{ scope: 'user' }, { scope: 'project', projectPath: tmpProject }]);
    await fs.mkdir(path.dirname(projectSettings()), { recursive: true });
    await fs.writeFile(projectSettings(), JSON.stringify({}, null, 2));
    await harnessPluginService.toggleEnabled({ key: KEY, enabled: true }, 'slug');
    expect((await readJson(projectSettings())).enabledPlugins).toEqual({ [KEY]: true });
  });

  it('#14: turning a plugin on creates a missing settings file; turning it off leaves none', async () => {
    await writeCatalog([{ scope: 'user' }]);
    const off = await harnessPluginService.toggleEnabled({ key: KEY, enabled: false, expectedMtime: '' });
    expect(off).toMatchObject({ success: true, mtime: '' });
    await expect(fs.stat(userSettings())).rejects.toMatchObject({ code: 'ENOENT' });

    const card = (await harnessPluginService.listCards()).cards[0];
    const on = await harnessPluginService.toggleEnabled({ key: KEY, enabled: true, expectedMtime: card.settingsMtime });
    expect(on.mtime).not.toBe('');
    expect((await readJson(userSettings())).enabledPlugins).toEqual({ [KEY]: true });
    expect((await harnessPluginService.listCards()).cards[0].enabled).toBe(true);
  });

  it('#10: the resolver the MCP and hook panels use gives the plugin card rule', async () => {
    await writeCatalog([{ scope: 'user' }]);
    await fs.writeFile(userSettings(), JSON.stringify({ enabledPlugins: { [KEY]: false } }));
    const entry = { scope: 'user' as const, installPath: path.join(tmpHome, 'plugins', 'cache', 'p') };
    expect((await harnessPluginService.enabledResolver())(KEY, entry as never)).toBe(false);
    await fs.writeFile(userSettings(), JSON.stringify({ enabledPlugins: { [KEY]: true } }));
    expect((await harnessPluginService.enabledResolver())(KEY, entry as never)).toBe(true);
  });
});

/**
 * RU-15.1 v2 #3 — the plugin switch carries the settings file's content version beside its
 * mtime. An outside write that kept the mtime (coarse-mtime volume) is simulated by restoring
 * the previous mtime right after it.
 */
describe('harnessPluginService — RU-15.1 v2 #3 (content version)', () => {
  let tmpHome: string;
  const userSettings = () => path.join(tmpHome, 'settings.json');

  async function writeCatalog(): Promise<void> {
    const file = path.join(tmpHome, 'plugins', 'installed_plugins.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({
      version: 2,
      plugins: { [KEY]: [{ scope: 'user', installPath: path.join(tmpHome, 'plugins', 'cache', 'p'), version: '1' }] },
    }));
  }

  /** An outside write that keeps the file's mtime exactly. */
  async function writeKeepingMtime(file: string, text: string): Promise<void> {
    const before = await fs.stat(file);
    await fs.writeFile(file, text);
    await fs.utimes(file, before.atime, before.mtime);
    expect((await fs.stat(file)).mtime.toISOString()).toBe(before.mtime.toISOString());
  }

  /** Run `race` once, right after the first full-text read of `file` (its handle closes). */
  function raceAfterFirstRead(file: string, race: () => Promise<void>): void {
    const realOpen = fs.open;
    let raced = false;
    vi.spyOn(fs, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      if (path.resolve(String(args[0])) !== path.resolve(file)) return handle;
      let readWhole = false;
      const realReadFile = handle.readFile.bind(handle);
      handle.readFile = ((...a: Parameters<typeof handle.readFile>) => {
        readWhole = true;
        return realReadFile(...a);
      }) as typeof handle.readFile;
      const realClose = handle.close.bind(handle);
      handle.close = async () => {
        await realClose();
        if (readWhole && !raced) {
          raced = true;
          await race();
        }
      };
      return handle;
    }) as typeof fs.open);
  }

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'plug1513-user-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    await writeCatalog();
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it('RU-15.1 v2 #3: cards and the toggle carry the version of the settings text; a toggle on it passes', async () => {
    await fs.writeFile(userSettings(), JSON.stringify({ enabledPlugins: {} }, null, 2));
    const list = await harnessPluginService.listCards();
    const card = list.cards[0];
    expect(card.settingsVersion).toBe(contentVersion(await fs.readFile(userSettings(), 'utf-8')));
    expect(list.settingsVersion).toBe(card.settingsVersion);
    const res = await harnessPluginService.toggleEnabled({ key: KEY, enabled: true, expectedMtime: card.settingsMtime, expectedVersion: card.settingsVersion });
    expect(res.version).toBe(contentVersion(await fs.readFile(userSettings(), 'utf-8')));
    await harnessPluginService.toggleEnabled({ key: KEY, enabled: false, expectedMtime: res.mtime, expectedVersion: res.version });
  });

  it('RU-15.1 v2 #3: the switch is refused when the settings file changed at the same mtime', async () => {
    await fs.writeFile(userSettings(), JSON.stringify({ enabledPlugins: {} }, null, 2));
    const card = (await harnessPluginService.listCards()).cards[0];
    const outside = JSON.stringify({ enabledPlugins: {}, model: 'opus' }, null, 2);
    await writeKeepingMtime(userSettings(), outside);
    await expect(
      harnessPluginService.toggleEnabled({ key: KEY, enabled: true, expectedMtime: card.settingsMtime, expectedVersion: card.settingsVersion }),
    ).rejects.toMatchObject({ code: 'HARNESS_STALE_WRITE', currentMtime: card.settingsMtime, currentVersion: contentVersion(outside) });
    expect(await fs.readFile(userSettings(), 'utf-8')).toBe(outside);
  });

  it("RU-15.1 v2 #3: the switch's own read-modify-write refuses a same-mtime write landing between its read and write", async () => {
    await fs.writeFile(userSettings(), JSON.stringify({ enabledPlugins: {} }, null, 2));
    // Another writer turns a second plugin on while this toggle is between its read and write.
    const outside = JSON.stringify({ enabledPlugins: { 'other@m': true } }, null, 2);
    raceAfterFirstRead(userSettings(), () => writeKeepingMtime(userSettings(), outside));
    await expect(
      harnessPluginService.toggleEnabled({ key: KEY, enabled: true }),
    ).rejects.toMatchObject({ code: 'HARNESS_STALE_WRITE' });
    expect(await fs.readFile(userSettings(), 'utf-8')).toBe(outside);
  });

  it('RU-15.1 v2 #3: a caller without a version keeps the mtime comparison', async () => {
    await fs.writeFile(userSettings(), JSON.stringify({ enabledPlugins: {} }, null, 2));
    const card = (await harnessPluginService.listCards()).cards[0];
    await writeKeepingMtime(userSettings(), JSON.stringify({ enabledPlugins: {}, model: 'opus' }, null, 2));
    await expect(harnessPluginService.toggleEnabled({ key: KEY, enabled: true, expectedMtime: card.settingsMtime })).resolves.toMatchObject({ success: true });
  });
});
