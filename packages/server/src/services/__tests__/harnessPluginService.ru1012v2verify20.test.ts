/**
 * RU-10.1.2 v2 verify20 신규-A: a plugin installed for this project only (`project` or `local`
 * scope, no user install) is listed — and its hook, MCP server, skill, command and agent copy
 * from that install with the request the panels send (the plugin source names the project of
 * the listed install: the card's own `projectSlug` for hooks, commands and agents, the panel's
 * project for MCP servers and skills). The panel side is covered by the client test
 * `harnessPluginCopySource.ru1012v2verify20.test.tsx`.
 * Real files under temp dirs; the project via a mocked `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

import { harnessHookService } from '../harnessHookService.js';
import { harnessMcpService } from '../harnessMcpService.js';
import { harnessSkillService } from '../harnessSkillService.js';
import { harnessCommandService } from '../harnessCommandService.js';
import { harnessAgentService } from '../harnessAgentService.js';
import { projectService } from '../projectService.js';

const SLUG = 'slug';
const KEY = 'plug@mkt';

describe('copying a plugin installed for this project only — RU-10.1.2 v2 verify20 신규-A', () => {
  let tmpHome: string;
  let tmpProject: string;
  let tmpEngine: string;
  const installRoot = () => path.join(tmpHome, 'plugins', 'cache', 'mkt', 'plug', 'v2');
  const write = async (file: string, value: unknown) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  };

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv20-user-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv20-project-'));
    tmpEngine = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv20-engine-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = path.join(tmpEngine, '.claude.json');
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
    const root = installRoot();
    await write(path.join(root, '.claude-plugin', 'plugin.json'), { name: 'plug' });
    await write(path.join(root, 'hooks', 'hooks.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo v2' }] }] } });
    await write(path.join(root, '.mcp.json'), { mcpServers: { srv: { command: 'srv-v2' } } });
    await write(path.join(root, 'skills', 'sk', 'SKILL.md'), '---\nname: sk\ndescription: skill v2\n---\nbody v2\n');
    await write(path.join(root, 'commands', 'cmd.md'), '---\ndescription: command v2\n---\nbody v2\n');
    await write(path.join(root, 'agents', 'plug-agent.md'), '---\nname: plug-agent\ndescription: agent v2\n---\nbody v2\n');
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
    await fs.rm(tmpEngine, { recursive: true, force: true });
  });

  for (const scope of ['project', 'local'] as const) {
    it(`a ${scope}-scope install alone: all five components copy to the user scope`, async () => {
      await write(path.join(tmpHome, 'plugins', 'installed_plugins.json'), {
        version: 2,
        plugins: { [KEY]: [{ scope, projectPath: tmpProject, installPath: installRoot(), version: 'v2' }] },
      });

      const [hook] = Object.values((await harnessHookService.listCards(SLUG)).cardsByEvent).flat()
        .filter((c) => c.scope === 'plugin');
      expect(hook.config.command).toBe('echo v2');
      await harnessHookService.copyHook({
        sourceScope: 'plugin', sourceProjectSlug: hook.projectSlug, sourcePluginKey: hook.pluginKey,
        sourceEvent: hook.event, sourceGroupIndex: hook.groupIndex, sourceHookIndex: hook.hookIndex,
        targetScope: 'user', onConflict: 'duplicate', acknowledgedWarning: true,
      });
      expect(await fs.readFile(path.join(tmpHome, 'settings.json'), 'utf-8')).toContain('echo v2');

      await harnessMcpService.copyServer({
        sourceScope: 'plugin', sourceProjectSlug: SLUG, sourcePluginKey: KEY, sourceFileKind: 'mcp.json',
        sourceName: 'srv', targetScope: 'user', targetName: 'srv', onConflict: 'overwrite',
      });
      expect(await fs.readFile(path.join(tmpEngine, '.claude.json'), 'utf-8')).toContain('srv-v2');

      await harnessSkillService.copySkill({
        sourceScope: 'plugin', sourceProjectSlug: SLUG, sourcePluginKey: KEY, sourceName: 'sk',
        targetScope: 'user', targetName: 'sk', onConflict: 'overwrite',
      });
      expect(await fs.readFile(path.join(tmpHome, 'skills', 'sk', 'SKILL.md'), 'utf-8')).toContain('skill v2');

      const command = (await harnessCommandService.listCards(SLUG)).cards.find((c) => c.scope === 'plugin')!;
      await harnessCommandService.copyCommand({
        sourceScope: 'plugin', sourceProjectSlug: command.projectSlug, sourcePluginKey: command.pluginKey,
        sourceRelativePath: command.relativePath, targetScope: 'user', onConflict: 'overwrite',
      });
      expect(await fs.readFile(path.join(tmpHome, 'commands', 'cmd.md'), 'utf-8')).toContain('body v2');

      const agent = (await harnessAgentService.listCards(SLUG)).cards.find((c) => c.scope === 'plugin')!;
      await harnessAgentService.copyAgent({
        sourceScope: 'plugin', sourceProjectSlug: agent.projectSlug, sourcePluginKey: agent.pluginKey,
        sourceName: agent.name, targetScope: 'user', onConflict: 'overwrite',
      });
      expect(await fs.readFile(path.join(tmpHome, 'agents', 'plug-agent.md'), 'utf-8')).toContain('body v2');
    });
  }
});
