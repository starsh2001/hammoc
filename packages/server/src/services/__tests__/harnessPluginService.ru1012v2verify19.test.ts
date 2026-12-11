/**
 * RU-10.1.2 v2 verify19 regressions for the install a project loads (Story 65.7 G-3 items):
 * - 신규-A: a plugin installed with `scope: "local"` for this project (`plugin install --scope
 *   local`) is the install this project loads — its hooks, MCP servers, skills, commands,
 *   agents and output styles are listed; a local install wins over this project's project-scope
 *   and the user's install; another project's local install is not listed here.
 * - 신규-B: opening or copying one plugin hook, MCP server, skill, command or agent finds it again
 *   in the install the list showed it from — not in the key's first install.
 * Real files under temp dirs; the project via a mocked `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

import { harnessPluginService } from '../harnessPluginService.js';
import { harnessHookService, resolveSourceLocation as resolveHookSource } from '../harnessHookService.js';
import { harnessMcpService, resolveSourceLocation as resolveMcpSource } from '../harnessMcpService.js';
import { harnessSkillService } from '../harnessSkillService.js';
import { resolveSkillSourceLocation } from '../harnessSkillLocation.js';
import { harnessCommandService, resolveCommandSourceLocation } from '../harnessCommandService.js';
import { harnessAgentService, resolveAgentSourceLocation } from '../harnessAgentService.js';
import { harnessOutputStyleService } from '../harnessOutputStyleService.js';
import { projectService } from '../projectService.js';

const SLUG = 'slug';

describe('plugin installs — RU-10.1.2 v2 verify19', () => {
  let tmpHome: string;
  let tmpProject: string;
  let tmpEngine: string;
  const KEY = 'plug@mkt';
  const installRoot = (version: string) => path.join(tmpHome, 'plugins', 'cache', 'mkt', 'plug', version);
  const write = async (file: string, value: unknown) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  };
  const installed = (entries: unknown[]) =>
    write(path.join(tmpHome, 'plugins', 'installed_plugins.json'), { version: 2, plugins: { [KEY]: entries } });
  const install = (scope: string, version: string, projectPath?: string) => ({
    scope,
    ...(projectPath ? { projectPath } : {}),
    installPath: installRoot(version),
    version,
  });
  /** A plugin install whose every component carries `tag` — the version it came from. */
  const writeInstall = async (version: string) => {
    const root = installRoot(version);
    await write(path.join(root, '.claude-plugin', 'plugin.json'), { name: 'plug' });
    await write(path.join(root, 'hooks', 'hooks.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: `echo ${version}` }] }] } });
    await write(path.join(root, '.mcp.json'), { mcpServers: { srv: { command: `srv-${version}` } } });
    await write(path.join(root, 'skills', 'sk', 'SKILL.md'), `---\nname: sk\ndescription: skill ${version}\n---\nbody ${version}\n`);
    await write(path.join(root, 'commands', 'cmd.md'), `---\ndescription: command ${version}\n---\nbody ${version}\n`);
    await write(path.join(root, 'agents', 'plug-agent.md'), `---\nname: plug-agent\ndescription: agent ${version}\n---\nbody ${version}\n`);
    await write(path.join(root, 'output-styles', 'terse.md'), `---\nname: terse\ndescription: style ${version}\n---\nbody ${version}\n`);
  };
  const pluginHookCards = async (slug?: string) =>
    Object.values((await harnessHookService.listCards(slug)).cardsByEvent).flat().filter((c) => c.scope === 'plugin');

  /** Where each list reads the plugin's components from — the install's version per list. */
  const listedFrom = async (slug: string) => {
    const [mcps, skills, commands, agents] = await Promise.all([
      harnessMcpService.listCards(slug),
      harnessSkillService.listCards(slug),
      harnessCommandService.listCards(slug),
      harnessAgentService.listCards(slug),
    ]);
    const styles = await (harnessOutputStyleService as unknown as {
      enumeratePluginCards(s: string, p: string): Promise<Array<{ description?: string }>>;
    }).enumeratePluginCards(slug, tmpProject);
    return {
      hooks: (await pluginHookCards(slug)).map((c) => c.config.command),
      mcp: mcps.cards.filter((c) => c.name === 'srv').flatMap((c) => c.sources).filter((s) => s.scope === 'plugin')
        .map((s) => (s.config as { command?: string }).command),
      skill: skills.cards.filter((c) => c.name === 'sk').flatMap((c) => c.sources).filter((s) => s.scope === 'plugin')
        .map((s) => s.frontmatter.description),
      command: commands.cards.filter((c) => c.scope === 'plugin').map((c) => c.frontmatter.description),
      agent: agents.cards.filter((c) => c.scope === 'plugin').map((c) => c.description),
      style: styles.map((c) => c.description),
    };
  };
  const from = (version: string) => ({
    hooks: [`echo ${version}`],
    mcp: [`srv-${version}`],
    skill: [`skill ${version}`],
    command: [`command ${version}`],
    agent: [`agent ${version}`],
    style: [`style ${version}`],
  });
  const none = { hooks: [], mcp: [], skill: [], command: [], agent: [], style: [] };

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv19-user-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv19-project-'));
    tmpEngine = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv19-engine-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = path.join(tmpEngine, '.claude.json');
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
    await writeInstall('v1');
    await writeInstall('v2');
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
    await fs.rm(tmpEngine, { recursive: true, force: true });
  });

  describe('신규-A a local-scope install is the install this project loads', () => {
    it('a local install alone lists its components once, and the card counts what the hook panel shows', async () => {
      await installed([install('local', 'v1', tmpProject)]);
      expect(await listedFrom(SLUG)).toEqual(from('v1'));
      const card = (await harnessPluginService.listCards(SLUG)).cards[0];
      expect(card.componentCounts.hooks).toBe((await pluginHookCards(SLUG)).length);
    });

    it('a local install wins over the user install and this project\'s project-scope install', async () => {
      await installed([install('user', 'v1'), install('local', 'v2', tmpProject)]);
      expect(await listedFrom(SLUG)).toEqual(from('v2'));
      await installed([install('project', 'v1', tmpProject), install('local', 'v2', tmpProject)]);
      expect(await listedFrom(SLUG)).toEqual(from('v2'));
    });

    it('another project\'s local install is not listed here', async () => {
      await installed([install('local', 'v1', path.join(tmpProject, '..', 'another-project'))]);
      expect(await listedFrom(SLUG)).toEqual(none);
    });
  });

  describe('신규-B opening or copying a component reads the install the list showed it from', () => {
    const userFile = () => path.join(tmpHome, 'settings.json');

    // user (v1, the key's first entry) + this project (v2): the lists show v2.
    beforeEach(() => installed([install('user', 'v1'), install('project', 'v2', tmpProject)]));

    it("a hook card opens and copies v2 — from the card's own coordinates", async () => {
      const [hook] = await pluginHookCards(SLUG);
      expect(hook.config.command).toBe('echo v2');
      const hookLoc = await resolveHookSource({
        scope: 'plugin', event: hook.event, groupIndex: hook.groupIndex, hookIndex: hook.hookIndex,
        projectSlug: hook.projectSlug, pluginKey: hook.pluginKey,
      });
      expect((await harnessHookService.readHook(hookLoc)).config.command).toBe('echo v2');
      await harnessHookService.copyHook({
        sourceScope: 'plugin', sourceProjectSlug: hook.projectSlug, sourcePluginKey: hook.pluginKey,
        sourceEvent: hook.event, sourceGroupIndex: hook.groupIndex, sourceHookIndex: hook.hookIndex,
        targetScope: 'user', onConflict: 'duplicate', acknowledgedWarning: true,
      });
      expect(await fs.readFile(userFile(), 'utf-8')).toContain('echo v2');
      expect(await fs.readFile(userFile(), 'utf-8')).not.toContain('echo v1');
    });

    it('an MCP server opens and copies v2 — the panel sends its project with a plugin source', async () => {
      const mcpLoc = await resolveMcpSource({ scope: 'plugin', name: 'srv', projectSlug: SLUG, pluginKey: KEY });
      expect(((await harnessMcpService.readServer(mcpLoc, 'srv')).config as { command?: string }).command).toBe('srv-v2');
      await harnessMcpService.copyServer({
        sourceScope: 'plugin', sourceProjectSlug: SLUG, sourcePluginKey: KEY, sourceName: 'srv',
        targetScope: 'user', targetName: 'srv', onConflict: 'overwrite',
      });
      expect(await fs.readFile(path.join(tmpEngine, '.claude.json'), 'utf-8')).toContain('srv-v2');
    });

    it('a skill opens and copies v2', async () => {
      const skillLoc = await resolveSkillSourceLocation({ scope: 'plugin', name: 'sk', projectSlug: SLUG, pluginKey: KEY });
      expect(skillLoc.absoluteRoot).toBe(path.join(installRoot('v2'), 'skills', 'sk'));
      await harnessSkillService.copySkill({
        sourceScope: 'plugin', sourceProjectSlug: SLUG, sourcePluginKey: KEY, sourceName: 'sk',
        targetScope: 'user', targetName: 'sk', onConflict: 'overwrite',
      });
      expect(await fs.readFile(path.join(tmpHome, 'skills', 'sk', 'SKILL.md'), 'utf-8')).toContain('skill v2');
    });

    it("a command card opens and copies v2 — from the card's own location", async () => {
      const command = (await harnessCommandService.listCards(SLUG)).cards.find((c) => c.scope === 'plugin')!;
      const commandLoc = await resolveCommandSourceLocation({
        scope: 'plugin', relativePath: command.relativePath, projectSlug: command.projectSlug, pluginKey: command.pluginKey,
      });
      expect((await harnessCommandService.readCommand(commandLoc)).body).toContain('body v2');
      await harnessCommandService.copyCommand({
        sourceScope: 'plugin', sourceProjectSlug: command.projectSlug, sourcePluginKey: command.pluginKey,
        sourceRelativePath: command.relativePath, targetScope: 'user', onConflict: 'overwrite',
      });
      expect(await fs.readFile(path.join(tmpHome, 'commands', 'cmd.md'), 'utf-8')).toContain('body v2');
    });

    it("an agent card opens and copies v2 — from the card's own location", async () => {
      const agent = (await harnessAgentService.listCards(SLUG)).cards.find((c) => c.scope === 'plugin')!;
      const agentLoc = await resolveAgentSourceLocation({
        scope: 'plugin', name: agent.name, projectSlug: agent.projectSlug, pluginKey: agent.pluginKey,
      });
      expect((await harnessAgentService.readAgent(agentLoc)).body).toContain('body v2');
      await harnessAgentService.copyAgent({
        sourceScope: 'plugin', sourceProjectSlug: agent.projectSlug, sourcePluginKey: agent.pluginKey,
        sourceName: agent.name, targetScope: 'user', onConflict: 'overwrite',
      });
      expect(await fs.readFile(path.join(tmpHome, 'agents', 'plug-agent.md'), 'utf-8')).toContain('body v2');
    });

    it('a user-only install opens without a project, as before', async () => {
      await installed([install('user', 'v1')]);
      const hookLoc = await resolveHookSource({ scope: 'plugin', event: 'Stop', groupIndex: 0, hookIndex: 0, pluginKey: KEY });
      expect((await harnessHookService.readHook(hookLoc)).config.command).toBe('echo v1');
      const mcpLoc = await resolveMcpSource({ scope: 'plugin', name: 'srv', pluginKey: KEY });
      expect(((await harnessMcpService.readServer(mcpLoc, 'srv')).config as { command?: string }).command).toBe('srv-v1');
      const skillLoc = await resolveSkillSourceLocation({ scope: 'plugin', name: 'sk', pluginKey: KEY });
      expect(skillLoc.absoluteRoot).toBe(path.join(installRoot('v1'), 'skills', 'sk'));
      const commandLoc = await resolveCommandSourceLocation({ scope: 'plugin', relativePath: 'cmd.md', pluginKey: KEY });
      expect((await harnessCommandService.readCommand(commandLoc)).body).toContain('body v1');
      const agentLoc = await resolveAgentSourceLocation({ scope: 'plugin', name: 'plug-agent', pluginKey: KEY });
      expect((await harnessAgentService.readAgent(agentLoc)).body).toContain('body v1');
    });
  });
});
