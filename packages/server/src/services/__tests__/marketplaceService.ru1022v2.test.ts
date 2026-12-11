/**
 * RU-10.2.2 v2 verdict regressions — marketplace catalog: object-form sources (#9),
 * wrong-shape JSON stays a per-market error (#10), local-scope installs (#11) and local
 * directory markets (#12).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { marketplaceService } from '../marketplaceService.js';
import { projectService } from '../projectService.js';

async function writeJson(file: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data, null, 2), 'utf-8');
}

describe('RU-10.2.2 v2 — marketplaceService.listCatalog', () => {
  let tmpHome: string;
  let tmpProject: string;
  let tmpOther: string;

  const manifest = (market: string) =>
    path.join(tmpHome, 'plugins', 'marketplaces', market, '.claude-plugin', 'marketplace.json');
  const known = (obj: Record<string, unknown>) => writeJson(path.join(tmpHome, 'plugins', 'known_marketplaces.json'), obj);
  const github = (repo: string) => ({ source: { source: 'github', repo } });

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'mkt-ru1022-home-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'mkt-ru1022-proj-'));
    tmpOther = await fs.mkdtemp(path.join(os.tmpdir(), 'mkt-ru1022-other-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    for (const d of [tmpHome, tmpProject, tmpOther]) await fs.rm(d, { recursive: true, force: true });
  });

  it('#9 an object-form plugin source is listed (standard type) instead of failing the whole catalog', async () => {
    await known({ a: github('o/a'), b: github('o/b') });
    await writeJson(manifest('a'), {
      plugins: [
        { name: 'remote', source: { source: 'github', repo: 'owner/remote' } },
        { name: 'local', source: './external_plugins/local' },
      ],
    });
    await writeJson(manifest('b'), { plugins: [{ name: 'other', source: './plugins/other' }] });

    const res = await marketplaceService.listCatalog('slug');
    expect(res.errors).toEqual([]);
    const byKey = Object.fromEntries(res.entries.map((e) => [e.key, e]));
    expect(byKey['remote@a'].pluginType).toBe('standard');
    expect(byKey['remote@a'].source).toBeUndefined();
    expect(byKey['local@a'].pluginType).toBe('external-mcp');
    expect(byKey['other@b']).toBeDefined();
  });

  it('#10 a marketplace.json that parses but has the wrong shape is that market\'s error only', async () => {
    await known({ nul: github('o/n'), obj: github('o/o'), good: github('o/g') });
    await fs.mkdir(path.dirname(manifest('nul')), { recursive: true });
    await fs.writeFile(manifest('nul'), 'null', 'utf-8');
    await writeJson(manifest('obj'), { plugins: {} });
    await writeJson(manifest('good'), { plugins: [{ name: 'ok', source: './plugins/ok' }] });

    const res = await marketplaceService.listCatalog('slug');
    expect(res.entries.map((e) => e.key)).toEqual(['ok@good']);
    expect(res.errors).toEqual(expect.arrayContaining([
      { marketplace: 'nul', code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code },
      { marketplace: 'obj', code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code },
    ]));
  });

  it('#10 an installed_plugins.json or known_marketplaces.json holding "null" degrades instead of throwing', async () => {
    await known({ good: github('o/g') });
    await writeJson(manifest('good'), { plugins: [{ name: 'ok', source: './plugins/ok' }] });
    await fs.writeFile(path.join(tmpHome, 'plugins', 'installed_plugins.json'), 'null', 'utf-8');
    const res = await marketplaceService.listCatalog('slug');
    expect(res.entries.map((e) => [e.key, e.installed])).toEqual([['ok@good', false]]);
    expect(res.formatWarning).toEqual({ reason: 'unexpectedShape' });

    await fs.writeFile(path.join(tmpHome, 'plugins', 'known_marketplaces.json'), 'null', 'utf-8');
    // RU-10.2.2 v2 #28: the empty catalog carries the unreadable-registry signal.
    expect(await marketplaceService.listCatalog('slug')).toMatchObject({ marketplaces: [], entries: [], registryWarning: { reason: 'unexpectedShape' } });
  });

  it('#11 a local-scope install counts only in the project it was made in', async () => {
    await known({ m: github('o/m') });
    await writeJson(manifest('m'), { plugins: [{ name: 'p1', source: './plugins/p1' }, { name: 'p2', source: './plugins/p2' }] });
    await writeJson(path.join(tmpHome, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: {
        'p1@m': [{ scope: 'local', projectPath: tmpOther, installPath: 'x', version: '1' }],
        'p2@m': [{ scope: 'local', projectPath: tmpProject, installPath: 'x', version: '1' }],
      },
    });
    const res = await marketplaceService.listCatalog('slug');
    const installed = Object.fromEntries(res.entries.map((e) => [e.key, e.installed]));
    expect(installed).toEqual({ 'p1@m': false, 'p2@m': true });
  });

  it('#12 a market added from a local directory is read from the installLocation Claude Code recorded', async () => {
    const dir = path.join(tmpOther, 'my-market');
    await writeJson(path.join(dir, '.claude-plugin', 'marketplace.json'), {
      plugins: [{ name: 'mine', source: './plugins/mine' }],
    });
    await fs.mkdir(path.join(dir, 'plugins', 'mine', 'commands'), { recursive: true });
    await fs.writeFile(path.join(dir, 'plugins', 'mine', 'commands', 'go.md'), '# go', 'utf-8');
    await known({ 'my-market': { source: { source: 'directory', path: dir }, installLocation: dir } });

    const res = await marketplaceService.listCatalog('slug');
    expect(res.errors).toEqual([]);
    expect(res.entries).toHaveLength(1);
    expect(res.entries[0]).toMatchObject({ key: 'mine@my-market', componentCounts: { commands: 1 } });
  });
});
