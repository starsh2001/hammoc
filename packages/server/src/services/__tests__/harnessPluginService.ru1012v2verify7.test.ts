/**
 * RU-10.1.2 v2 verify7 regressions for the plugin panel (Story 65.6 G-source items):
 * - #20 · #20 new-A: a card's MCP server count reads a plugin's servers the way the
 *   engine (and the MCP panel) does — a wrapped or flat `.mcp.json`, and the manifest's
 *   `mcpServers` as servers, a servers file, or an array of those.
 * - #22: market metadata (`known_marketplaces.json`, each market's `marketplace.json`)
 *   only fills a card's optional `category` — a broken one leaves that metadata out
 *   instead of failing the list; a local-directory market is read at its
 *   `installLocation`, where the market panel reads it.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessPluginService } from '../harnessPluginService.js';
import { projectService } from '../projectService.js';

describe('harnessPluginService — RU-10.1.2 v2 verify7', () => {
  let tmpHome: string;
  let tmpProject: string;
  let tmpMarketDir: string;
  const writeJson = async (file: string, value: unknown) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(value, null, 2));
  };
  const installPathOf = (name: string, market: string) => path.join(tmpHome, 'plugins', 'cache', market, name, 'v1');
  const install = async (plugins: Array<[name: string, market: string]>) => {
    const entries: Record<string, unknown> = {};
    for (const [name, market] of plugins) {
      entries[`${name}@${market}`] = [{ scope: 'user', installPath: installPathOf(name, market), version: 'v1' }];
      await writeJson(path.join(installPathOf(name, market), '.claude-plugin', 'plugin.json'), { name });
    }
    await writeJson(path.join(tmpHome, 'plugins', 'installed_plugins.json'), { version: 2, plugins: entries });
  };
  const marketMeta = (market: string) => path.join(tmpHome, 'plugins', 'marketplaces', market, '.claude-plugin', 'marketplace.json');
  const known = (value: unknown) => writeJson(path.join(tmpHome, 'plugins', 'known_marketplaces.json'), value);
  const cards = async () => (await harnessPluginService.listCards()).cards;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv7-user-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv7-project-'));
    tmpMarketDir = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv7-market-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
    await fs.rm(tmpMarketDir, { recursive: true, force: true });
  });

  describe('#20 · #20 new-A MCP server count', () => {
    beforeEach(() => install([['plug', 'mkt']]));
    const root = () => installPathOf('plug', 'mkt');

    it('counts the servers of a manifest naming a servers file (wrapped and flat)', async () => {
      await writeJson(path.join(root(), '.claude-plugin', 'plugin.json'), { name: 'plug', mcpServers: './servers.json' });
      await writeJson(path.join(root(), 'servers.json'), { mcpServers: { a: { command: 'a' }, b: { command: 'b' } } });
      expect((await cards())[0].componentCounts.mcpServers).toBe(2);
      await writeJson(path.join(root(), 'servers.json'), { a: { command: 'a' } });
      expect((await cards())[0].componentCounts.mcpServers).toBe(1);
    });

    it('counts .mcp.json, inline manifest servers and an array part once per name; skips MCPB bundles', async () => {
      await writeJson(path.join(root(), '.mcp.json'), { mcpServers: { a: { command: 'a' } } });
      await writeJson(path.join(root(), '.claude-plugin', 'plugin.json'), {
        name: 'plug',
        mcpServers: ['./more.json', { c: { command: 'c' }, a: { command: 'dup' } }, './x.mcpb'],
      });
      await writeJson(path.join(root(), 'more.json'), { d: { command: 'd' } });
      const card = (await cards())[0];
      expect(card.componentCounts.mcpServers).toBe(3);
      expect(card.pluginType).toBe('external-mcp');
    });
  });

  describe('#22 market metadata', () => {
    beforeEach(() => install([['one', 'good'], ['two', 'bad']]));

    it('a broken marketplace.json leaves only that market\'s category out', async () => {
      await known({ good: { source: { source: 'github', repo: 'o/good' } }, bad: { source: { source: 'github', repo: 'o/bad' } } });
      await writeJson(marketMeta('good'), { plugins: [{ name: 'one', category: 'tools' }] });
      await fs.mkdir(path.dirname(marketMeta('bad')), { recursive: true });
      await fs.writeFile(marketMeta('bad'), '{ "plugins": [ ');
      const list = await cards();
      expect(list.map((c) => [c.key, c.category])).toEqual([['one@good', 'tools'], ['two@bad', undefined]]);
    });

    it('a marketplace.json whose plugins is an object is skipped the same way', async () => {
      await known({ good: {}, bad: {} });
      await writeJson(marketMeta('good'), { plugins: [{ name: 'one', category: 'tools' }] });
      await writeJson(marketMeta('bad'), { plugins: { two: { category: 'x' } } });
      expect((await cards()).map((c) => c.category)).toEqual(['tools', undefined]);
    });

    it('a broken known_marketplaces.json leaves all categories out, the list still renders', async () => {
      await fs.mkdir(path.join(tmpHome, 'plugins'), { recursive: true });
      await fs.writeFile(path.join(tmpHome, 'plugins', 'known_marketplaces.json'), '{ broken');
      const list = await cards();
      expect(list.map((c) => [c.key, c.category])).toEqual([['one@good', undefined], ['two@bad', undefined]]);
    });

    it('a local-directory market\'s metadata is read at its installLocation', async () => {
      await known({ good: { source: { source: 'directory', path: tmpMarketDir }, installLocation: tmpMarketDir } });
      await writeJson(path.join(tmpMarketDir, '.claude-plugin', 'marketplace.json'), { plugins: [{ name: 'one', category: 'local-tools' }] });
      expect((await cards())[0]).toMatchObject({ key: 'one@good', category: 'local-tools' });
    });
  });
});
