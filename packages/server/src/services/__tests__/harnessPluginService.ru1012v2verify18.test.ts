/**
 * RU-10.1.2 v2 verify18 regressions for plugin components (Story 65.7 G-3 items):
 * - #25: a plugin card's "hooks × N" counts the hook cards the hook panel shows for that plugin —
 *   every hook of every group, read as JSONC, the kinds the panel shows a card for.
 * - #28: a plugin installed for the user and for this project shows its hooks, MCP servers,
 *   skills, commands, agents and output styles once — from the install this project loads (this
 *   project's, else the user's); a plugin only other projects installed is not listed here.
 * Real files under temp dirs; the project via a mocked `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { LINT_RULE_IDS } from '@hammoc/shared';
import { harnessPluginService } from '../harnessPluginService.js';
import { harnessHookService } from '../harnessHookService.js';
import { harnessMcpService } from '../harnessMcpService.js';
import { harnessSkillService } from '../harnessSkillService.js';
import { harnessCommandService } from '../harnessCommandService.js';
import { harnessAgentService } from '../harnessAgentService.js';
import { harnessLintService } from '../harnessLintService.js';
import { projectService } from '../projectService.js';

describe('plugin components — RU-10.1.2 v2 verify18', () => {
  let tmpHome: string;
  let tmpProject: string;
  let tmpEngine: string;
  const KEY = 'plug@mkt';
  const installRoot = () => path.join(tmpHome, 'plugins', 'cache', 'mkt', 'plug', 'v1');
  const write = async (file: string, value: unknown) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  };
  const installed = (entries: unknown[]) =>
    write(path.join(tmpHome, 'plugins', 'installed_plugins.json'), { version: 2, plugins: { [KEY]: entries } });
  const userInstall = () => ({ scope: 'user', installPath: installRoot(), version: 'v1' });
  const projectInstall = (projectPath: string) => ({ scope: 'project', projectPath, installPath: installRoot(), version: 'v1' });
  const pluginHookCards = async (slug?: string) =>
    Object.values((await harnessHookService.listCards(slug)).cardsByEvent).flat().filter((c) => c.scope === 'plugin');

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv18-user-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv18-project-'));
    tmpEngine = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv18-engine-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = path.join(tmpEngine, '.claude.json');
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
    await write(path.join(installRoot(), '.claude-plugin', 'plugin.json'), { name: 'plug' });
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
    await fs.rm(tmpEngine, { recursive: true, force: true });
  });

  describe('#25 the card counts the hook cards the hook panel shows', () => {
    beforeEach(() => installed([userInstall()]));
    const hooksFile = () => path.join(installRoot(), 'hooks', 'hooks.json');
    const cardCount = async () => (await harnessPluginService.listCards()).cards[0].componentCounts.hooks;

    it('counts every hook of every group, not the groups', async () => {
      await write(hooksFile(), {
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'a' }] }],
          Stop: [{ hooks: [{ type: 'command', command: 'b' }, { type: 'command', command: 'c' }] }],
        },
      });
      expect(await cardCount()).toBe(3);
      expect(await pluginHookCards()).toHaveLength(3);
    });

    it('reads a hooks.json with comments as the hook panel does', async () => {
      await write(hooksFile(), '{\n  // comment\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "a" },] }] }\n}\n');
      expect(await pluginHookCards()).toHaveLength(1);
      expect(await cardCount()).toBe(1);
    });

    it('leaves out a hook kind the panel shows no card for', async () => {
      await write(hooksFile(), {
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'a' }] }, { hooks: [{ type: 'http', url: 'https://example.invalid' }] }] },
      });
      expect(await pluginHookCards()).toHaveLength(1);
      expect(await cardCount()).toBe(1);
    });
  });

  describe('#28 one install per plugin', () => {
    beforeEach(async () => {
      const root = installRoot();
      await write(path.join(root, 'hooks', 'hooks.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo plug' }] }] } });
      await write(path.join(root, '.mcp.json'), { mcpServers: { srv: { command: 'srv' } } });
      await write(path.join(root, 'skills', 'sk', 'SKILL.md'), '---\nname: sk\ndescription: a skill\n---\nbody\n');
      await write(path.join(root, 'commands', 'cmd.md'), '---\ndescription: a command\n---\nbody\n');
      await write(path.join(root, 'agents', 'plug-agent.md'), '---\nname: plug-agent\ndescription: an agent\n---\nbody\n');
    });

    const components = async (slug?: string) => {
      const [mcps, skills, commands, agents] = await Promise.all([
        harnessMcpService.listCards(slug),
        harnessSkillService.listCards(slug),
        harnessCommandService.listCards(slug),
        harnessAgentService.listCards(slug),
      ]);
      return {
        hooks: (await pluginHookCards(slug)).length,
        mcp: mcps.cards.filter((c) => c.name === 'srv').flatMap((c) => c.sources).filter((s) => s.scope === 'plugin').length,
        skill: skills.cards.filter((c) => c.name === 'sk').flatMap((c) => c.sources).filter((s) => s.scope === 'plugin').length,
        command: commands.cards.filter((c) => c.scope === 'plugin').length,
        agent: agents.cards.filter((c) => c.scope === 'plugin').length,
      };
    };
    const once = { hooks: 1, mcp: 1, skill: 1, command: 1, agent: 1 };
    const none = { hooks: 0, mcp: 0, skill: 0, command: 0, agent: 0 };

    it('a plugin installed for the user and this project lists its components once', async () => {
      await installed([userInstall(), projectInstall(tmpProject)]);
      expect(await components('slug')).toEqual(once);
      expect(await components()).toEqual(once);
      const lint = await harnessLintService.evaluate({
        scope: 'project',
        projectSlug: 'slug',
        rulePreferences: Object.fromEntries(LINT_RULE_IDS.map((id) => [id, true])) as never,
      });
      expect(lint.issues.filter((i) => i.ruleId === 'naming/duplicate-across-sources')).toEqual([]);
      // The plugin panel still has a card per install (its toggle targets — #12).
      expect((await harnessPluginService.listCards('slug')).cards).toHaveLength(2);
    });

    it('a plugin only another project installed is not listed here', async () => {
      await installed([projectInstall(path.join(tmpProject, '..', 'another-project'))]);
      expect(await components('slug')).toEqual(none);
    });

    it('a user-only install lists as before', async () => {
      await installed([userInstall()]);
      expect(await components('slug')).toEqual(once);
    });
  });
});
