/**
 * RU-10.1.1 v2 verify20 신규-A regression tests — a plugin command's workbench card is named
 * the way the engine and the chat palette invoke it, `/<plugin>:<command>`. Two plugins
 * shipping the same file name are two commands: no same-scope duplicate warning, two in
 * the palette count; a project `/deploy` and a plugin `deploy.md` are two as well. The
 * palette's disk scan and the workbench card name the same file the same way.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessCommandService, resolveCommandSourceLocation } from '../harnessCommandService.js';
import { evaluateNamingDuplicates } from '../harnessLintService.js';
import { commandService } from '../commandService.js';
import { projectService } from '../projectService.js';

async function writeFile(abs: string, body: string): Promise<void> {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, body, 'utf-8');
}

describe('harnessCommandService — RU-10.1.1 v2 verify20 신규-A', () => {
  let userRoot: string;
  let projectRoot: string;
  let pluginsRoot: string;

  async function installPlugins(keys: string[]): Promise<Record<string, string>> {
    const installs: Record<string, string> = {};
    const plugins: Record<string, unknown> = {};
    for (const key of keys) {
      const installPath = path.join(pluginsRoot, key.replace('@', '-'));
      await fs.mkdir(installPath, { recursive: true });
      installs[key] = installPath;
      plugins[key] = [{ scope: 'user', installPath, version: 'a', installedAt: '2026-04-01T00:00:00Z' }];
    }
    await writeFile(
      path.join(userRoot, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins }, null, 2),
    );
    // On, so their commands are in the palette count.
    await writeFile(
      path.join(userRoot, 'settings.json'),
      JSON.stringify({ enabledPlugins: Object.fromEntries(keys.map((k) => [k, true])) }, null, 2),
    );
    return installs;
  }

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'v20-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'v20-project-'));
    pluginsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'v20-plugins-'));
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(userRoot, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
    await fs.rm(pluginsRoot, { recursive: true, force: true });
  });

  it('two plugins with the same file name are /a:x and /b:x — no duplicate warning, two in the palette', async () => {
    const installs = await installPlugins(['a@m', 'b@m']);
    await writeFile(path.join(installs['a@m'], 'commands', 'x.md'), '# a\n');
    await writeFile(path.join(installs['b@m'], 'commands', 'x.md'), '# b\n');

    const res = await harnessCommandService.listCards('slug');
    const names = res.cards.filter((c) => c.scope === 'plugin').map((c) => c.slashName).sort();
    expect(names).toEqual(['/a:x', '/b:x']);
    expect(res.paletteVisibleCount).toBe(2);

    const issues = evaluateNamingDuplicates({
      skills: { cards: [] } as never,
      mcps: { cards: [] } as never,
      hooks: { groups: [] } as never,
      commands: res,
      agents: { cards: [] } as never,
    });
    expect(issues).toEqual([]);
  });

  it('a folder inside a plugin keeps the plugin in front: commands/sub/y.md → /a:sub:y', async () => {
    const installs = await installPlugins(['a@m']);
    await writeFile(path.join(installs['a@m'], 'commands', 'sub', 'y.md'), '# y\n');
    const res = await harnessCommandService.listCards('slug');
    const card = res.cards.find((c) => c.scope === 'plugin' && c.relativePath === 'sub/y.md');
    expect(card?.slashName).toBe('/a:sub:y');
  });

  it('a project /deploy and a plugin deploy.md are two palette commands', async () => {
    const installs = await installPlugins(['ops@m']);
    await writeFile(path.join(installs['ops@m'], 'commands', 'deploy.md'), '# ops deploy\n');
    await writeFile(path.join(projectRoot, '.claude', 'commands', 'deploy.md'), '# project deploy\n');
    const res = await harnessCommandService.listCards('slug');
    expect(res.cards.map((c) => c.slashName).sort()).toEqual(['/deploy', '/ops:deploy']);
    expect(res.paletteVisibleCount).toBe(2);
  });

  it('the source location the workbench resolves for a plugin command carries the same name', async () => {
    const installs = await installPlugins(['tools@r5']);
    await writeFile(path.join(installs['tools@r5'], 'commands', 'create-board-issue.md'), '# t\n');
    const loc = await resolveCommandSourceLocation({
      scope: 'plugin',
      relativePath: 'create-board-issue.md',
      pluginKey: 'tools@r5',
    });
    expect(loc.slashName).toBe('/tools:create-board-issue');
  });

  it('the chat palette disk scan and the workbench card name the same plugin file the same way', async () => {
    const installs = await installPlugins(['tools@r5']);
    await writeFile(path.join(installs['tools@r5'], 'commands', 'ops', 'x.md'), '# t\n');
    // The palette reads `<home>/.claude/plugins/installed_plugins.json`; the workbench reads
    // the harness home override — point both at the same catalog.
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'v20-home-'));
    try {
      await writeFile(
        path.join(home, '.claude', 'plugins', 'installed_plugins.json'),
        await fs.readFile(path.join(userRoot, 'plugins', 'installed_plugins.json'), 'utf-8'),
      );
      vi.spyOn(os, 'homedir').mockReturnValue(home);
      const palette = await commandService.scanClaudeCommands(projectRoot);
      const res = await harnessCommandService.listCards('slug');
      const card = res.cards.find((c) => c.scope === 'plugin');
      expect(card?.slashName).toBe('/tools:ops:x');
      expect(palette.filter((c) => c.scope === 'plugin').map((c) => c.command)).toEqual([card!.slashName]);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
