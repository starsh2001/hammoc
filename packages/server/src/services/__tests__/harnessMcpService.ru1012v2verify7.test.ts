/**
 * RU-10.1.2 v2 verify7 regressions for the MCP panel's plugin servers (Story 65.6
 * G-source items) — the panel reads a plugin's servers the way the engine does:
 * - #20: a plugin `.mcp.json` is flat or under an `mcpServers` wrapper.
 * - #20 new-A: a plugin manifest's `mcpServers` is an object of servers, a path to a
 *   servers file inside the plugin, an MCPB bundle, or an array of those.
 * Real files under temp dirs: the harness root via HAMMOC_HARNESS_HOME_OVERRIDE, the
 * engine's file via HAMMOC_ENGINE_CONFIG_OVERRIDE, the project via a mocked
 * `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessMcpService, resolveSourceLocation } from '../harnessMcpService.js';
import { projectService } from '../projectService.js';

const KEY = 'plug@mkt';

describe('harnessMcpService — RU-10.1.2 v2 verify7', () => {
  let userRoot: string;
  let projectRoot: string;
  let engineRoot: string;
  let installPath: string;
  const writeJson = async (file: string, value: unknown) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(value, null, 2));
  };
  const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));
  const manifest = () => path.join(installPath, '.claude-plugin', 'plugin.json');
  const pluginCards = async () => (await harnessMcpService.listCards('slug')).cards.filter((c) => c.activeScope === 'plugin');

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpv7-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpv7-project-'));
    engineRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpv7-engine-'));
    installPath = path.join(userRoot, 'plugins', 'cache', 'mkt', 'plug', 'v1');
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    await writeJson(path.join(userRoot, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: { [KEY]: [{ scope: 'user', installPath, version: 'v1' }] },
    });
    await writeJson(path.join(userRoot, 'settings.json'), { enabledPlugins: { [KEY]: true } });
    await writeJson(manifest(), { name: 'plug' });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = path.join(engineRoot, '.claude.json');
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(userRoot, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
    await fs.rm(engineRoot, { recursive: true, force: true });
  });

  it('#20: a wrapped plugin .mcp.json lists its servers, not one server named mcpServers', async () => {
    await writeJson(path.join(installPath, '.mcp.json'), { mcpServers: { a: { command: 'a' }, b: { url: 'https://b' } } });
    const cards = await pluginCards();
    expect(cards.map((c) => c.name).sort()).toEqual(['a', 'b']);
    expect(cards.every((c) => c.enabled)).toBe(true);
    const source = await resolveSourceLocation({ scope: 'plugin', name: 'a', pluginKey: KEY, fileKind: 'mcp.json' });
    expect((await harnessMcpService.readServer(source, 'a')).config).toEqual({ command: 'a' });
  });

  it('#20: a flat plugin .mcp.json reads as before', async () => {
    await writeJson(path.join(installPath, '.mcp.json'), { a: { command: 'a' } });
    expect((await pluginCards()).map((c) => c.name)).toEqual(['a']);
  });

  it('#20: copying a wrapped plugin server writes that server, not the whole map', async () => {
    await writeJson(path.join(installPath, '.mcp.json'), { mcpServers: { a: { command: 'a' } } });
    await harnessMcpService.copyServer({
      sourceScope: 'plugin', sourcePluginKey: KEY, sourceName: 'a', sourceFileKind: 'mcp.json',
      targetScope: 'project', targetProjectSlug: 'slug', targetName: 'a', onConflict: 'overwrite',
    });
    expect((await readJson(path.join(projectRoot, '.mcp.json'))).mcpServers).toEqual({ a: { command: 'a' } });
  });

  it('#20 new-A: a manifest naming a servers file (wrapped or flat) lists its servers, no malformed', async () => {
    await writeJson(manifest(), { name: 'plug', mcpServers: './servers.json' });
    await writeJson(path.join(installPath, 'servers.json'), { mcpServers: { w: { command: 'w' } } });
    let list = await harnessMcpService.listCards('slug');
    expect(list.cards.filter((c) => c.activeScope === 'plugin').map((c) => c.name)).toEqual(['w']);
    expect(list.malformed.filter((m) => m.scope === 'plugin')).toEqual([]);
    const card = list.cards.find((c) => c.name === 'w')!;
    expect(card.enabled).toBe(true);
    expect(card.sources[0]).toMatchObject({ sourceFileKind: 'plugin.json', absoluteFile: path.join(installPath, 'servers.json') });
    const source = await resolveSourceLocation({ scope: 'plugin', name: 'w', pluginKey: KEY, fileKind: 'plugin.json' });
    expect((await harnessMcpService.readServer(source, 'w')).config).toEqual({ command: 'w' });

    await writeJson(path.join(installPath, 'servers.json'), { f: { command: 'f' } });
    list = await harnessMcpService.listCards('slug');
    expect(list.cards.filter((c) => c.activeScope === 'plugin').map((c) => c.name)).toEqual(['f']);
  });

  it('#20 new-A: an array of a path and servers lists both; MCPB bundles and out-of-plugin paths are skipped, not malformed', async () => {
    await writeJson(path.join(userRoot, 'outside.json'), { o: { command: 'o' } });
    await writeJson(manifest(), {
      name: 'plug',
      mcpServers: ['./a.json', { c: { command: 'c' } }, './bundle.mcpb', 'https://example.com/x.mcpb', '../../../../../outside.json'],
    });
    await writeJson(path.join(installPath, 'a.json'), { a: { command: 'a' } });
    const list = await harnessMcpService.listCards('slug');
    expect(list.cards.filter((c) => c.activeScope === 'plugin').map((c) => c.name).sort()).toEqual(['a', 'c']);
    expect(list.malformed.filter((m) => m.scope === 'plugin')).toEqual([]);
  });

  it('#20 new-A: an object manifest field reads as before', async () => {
    await writeJson(manifest(), { name: 'plug', mcpServers: { m: { command: 'm' } } });
    const cards = await pluginCards();
    expect(cards.map((c) => c.name)).toEqual(['m']);
    expect(cards[0].sources[0]).toMatchObject({ sourceFileKind: 'plugin.json', absoluteFile: manifest() });
  });
});
