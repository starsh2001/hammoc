/**
 * RU-10.1.2 v2 verify7 regressions (Story 65.6 G-source items):
 * - #19: a project that no longer resolves (removed or moved in another tab) is a
 *   missing harness root for the hook, MCP, command and agent services — their lists
 *   skip the project layer and render user/plugin cards, a single request is
 *   HARNESS_ROOT_MISSING (404), and the controllers' catch-all message no longer
 *   calls a failed read a "write error".
 *   verify9: the skill requests (location, read, copy on either side) take the same path.
 * - #23: the first hook of a project without `.claude/` is created along with the folder.
 * Real files under temp dirs; the project via a mocked `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { harnessHookService, resolveSourceLocation as resolveHookSource } from '../harnessHookService.js';
import { harnessMcpService, resolveSourceLocation as resolveMcpSource } from '../harnessMcpService.js';
import { harnessCommandService, resolveCommandSourceLocation } from '../harnessCommandService.js';
import { harnessAgentService, resolveAgentSourceLocation } from '../harnessAgentService.js';
import { harnessSkillService } from '../harnessSkillService.js';
import { resolveSkillSourceLocation } from '../harnessSkillLocation.js';
import { projectService } from '../projectService.js';

const ROOT_MISSING = { code: HARNESS_ERRORS.HARNESS_ROOT_MISSING.code };

describe('harness services — RU-10.1.2 v2 verify7', () => {
  let userRoot: string;
  let projectRoot: string;
  let engineRoot: string;
  const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hookv7-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hookv7-project-'));
    engineRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hookv7-engine-'));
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

  describe('#19 an unresolved project', () => {
    const plugin = () => path.join(userRoot, 'plugins', 'cache', 'mkt', 'plug', 'v1');

    beforeEach(async () => {
      vi.mocked(projectService.resolveOriginalPath).mockImplementation(async () => {
        const err = new Error('project not found') as NodeJS.ErrnoException;
        err.code = 'PROJECT_NOT_FOUND';
        throw err;
      });
      // An installed, enabled plugin — each list also shows its cards.
      await fs.mkdir(path.join(userRoot, 'plugins'), { recursive: true });
      await fs.writeFile(path.join(userRoot, 'plugins', 'installed_plugins.json'), JSON.stringify({
        version: 2, plugins: { 'plug@mkt': [{ scope: 'user', installPath: plugin(), version: 'v1' }] },
      }));
      await fs.writeFile(path.join(userRoot, 'settings.json'), JSON.stringify({
        enabledPlugins: { 'plug@mkt': true },
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'u' }] }] },
      }));
    });

    it('the hook list skips the project layer and shows the user and plugin hooks', async () => {
      await fs.mkdir(path.join(plugin(), 'hooks'), { recursive: true });
      await fs.writeFile(path.join(plugin(), 'hooks', 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'p' }] }] } }));
      const list = await harnessHookService.listCards('gone');
      expect(list.cardsByEvent.Stop.map((c) => c.scope).sort()).toEqual(['plugin', 'user']);
    });

    it('the MCP list skips the project layer and shows the user and plugin servers', async () => {
      await fs.writeFile(path.join(engineRoot, '.claude.json'), JSON.stringify({ mcpServers: { u: { command: 'node' } } }));
      await fs.mkdir(plugin(), { recursive: true });
      await fs.writeFile(path.join(plugin(), '.mcp.json'), JSON.stringify({ p: { command: 'p' } }));
      const list = await harnessMcpService.listCards('gone');
      expect(list.cards.map((c) => [c.name, c.activeScope, c.enabled]).sort()).toEqual([['p', 'plugin', true], ['u', 'user', true]]);
    });

    it('the command and agent lists skip the project layer and show the user and plugin cards', async () => {
      await fs.mkdir(path.join(userRoot, 'commands'), { recursive: true });
      await fs.writeFile(path.join(userRoot, 'commands', 'hello.md'), '---\ndescription: hi\n---\nbody\n');
      await fs.mkdir(path.join(plugin(), 'commands'), { recursive: true });
      await fs.writeFile(path.join(plugin(), 'commands', 'plugcmd.md'), '---\ndescription: p\n---\nbody\n');
      await fs.mkdir(path.join(userRoot, 'agents'), { recursive: true });
      await fs.writeFile(path.join(userRoot, 'agents', 'helper.md'), '---\nname: helper\ndescription: helps\n---\nbody\n');
      await fs.mkdir(path.join(plugin(), 'agents'), { recursive: true });
      await fs.writeFile(path.join(plugin(), 'agents', 'plugagent.md'), '---\nname: plugagent\ndescription: p\n---\nbody\n');
      const commands = await harnessCommandService.listCards('gone');
      expect(commands.cards.map((c) => c.scope).sort()).toEqual(['plugin', 'user']);
      const agents = await harnessAgentService.listCards('gone');
      expect(agents.cards.map((c) => c.scope).sort()).toEqual(['plugin', 'user']);
    });

    it('a single project request is HARNESS_ROOT_MISSING (404), not a 500', async () => {
      await expect(resolveHookSource({ scope: 'project', projectSlug: 'gone', event: 'Stop', groupIndex: 0, hookIndex: 0 })).rejects.toMatchObject(ROOT_MISSING);
      await expect(resolveMcpSource({ scope: 'project', projectSlug: 'gone', name: 's' })).rejects.toMatchObject(ROOT_MISSING);
      await expect(resolveCommandSourceLocation({ scope: 'project', projectSlug: 'gone', relativePath: 'hello.md' })).rejects.toMatchObject(ROOT_MISSING);
      await expect(resolveAgentSourceLocation({ scope: 'project', projectSlug: 'gone', name: 'helper' })).rejects.toMatchObject(ROOT_MISSING);
      await expect(harnessHookService.createHook({
        scope: 'project', projectSlug: 'gone', event: 'Stop', config: { type: 'command', command: 'x' },
      })).rejects.toMatchObject(ROOT_MISSING);
    });

    // verify9: the skill requests resolved the project root through projectService directly,
    // so PROJECT_NOT_FOUND fell to the controllers' catch-all 500.
    it('a single project skill request (read, update, bundle file, copy either side) is HARNESS_ROOT_MISSING', async () => {
      // The skill location backs the REST read, update and bundle file read/write.
      await expect(resolveSkillSourceLocation({ scope: 'project', projectSlug: 'gone', name: 'foo' })).rejects.toMatchObject(ROOT_MISSING);
      await fs.mkdir(path.join(userRoot, 'skills', 'foo'), { recursive: true });
      await fs.writeFile(path.join(userRoot, 'skills', 'foo', 'SKILL.md'), '---\nname: foo\ndescription: d\n---\nbody\n');
      await expect(harnessSkillService.copySkill({
        sourceScope: 'project', sourceProjectSlug: 'gone', sourceName: 'foo',
        targetScope: 'user', targetName: 'bar', onConflict: 'overwrite',
      })).rejects.toMatchObject(ROOT_MISSING);
      await expect(harnessSkillService.copySkill({
        sourceScope: 'user', sourceName: 'foo',
        targetScope: 'project', targetProjectSlug: 'gone', targetName: 'foo', onConflict: 'overwrite',
      })).rejects.toMatchObject(ROOT_MISSING);
      // The project went away between resolving the skill and reading it.
      await expect(harnessSkillService.readSkill({
        scope: 'project', projectSlug: 'gone', absoluteRoot: path.join(projectRoot, '.claude', 'skills', 'foo'),
      })).rejects.toMatchObject(ROOT_MISSING);
      // ...or between resolving the copy source and checking it for outside links.
      await fs.mkdir(path.join(projectRoot, '.claude', 'skills', 'foo'), { recursive: true });
      vi.mocked(projectService.resolveOriginalPath).mockResolvedValueOnce(projectRoot);
      await expect(harnessSkillService.copySkill({
        sourceScope: 'project', sourceProjectSlug: 'gone', sourceName: 'foo',
        targetScope: 'user', targetName: 'baz', onConflict: 'overwrite',
      })).rejects.toMatchObject(ROOT_MISSING);
    });

    it('the skill list still skips the project layer and shows the user skill', async () => {
      await fs.mkdir(path.join(userRoot, 'skills', 'foo'), { recursive: true });
      await fs.writeFile(path.join(userRoot, 'skills', 'foo', 'SKILL.md'), '---\nname: foo\ndescription: d\n---\nbody\n');
      const list = await harnessSkillService.listCards('gone');
      expect(list.cards.find((c) => c.name === 'foo')?.sources.map((s) => s.scope)).toEqual(['user']);
    });
  });

  it('#19: the harness catch-all message names no write in any of the six languages', async () => {
    const localesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../locales');
    const writeWords: Record<string, RegExp> = {
      en: /writ/i, ko: /쓰기/, ja: /書き込み/, es: /escrit/i, pt: /grava/i, 'zh-CN': /写入/,
    };
    for (const [locale, word] of Object.entries(writeWords)) {
      const text = (await readJson(path.join(localesDir, locale, 'server.json'))).harness.error.writeError;
      expect(typeof text, locale).toBe('string');
      expect(text, locale).not.toMatch(word);
    }
  });

  describe('#23 a project without .claude/', () => {
    const settings = () => path.join(projectRoot, '.claude', 'settings.json');
    const localSettings = () => path.join(projectRoot, '.claude', 'settings.local.json');

    it('the first hook is created with the folder', async () => {
      const res = await harnessHookService.createHook({
        scope: 'project', projectSlug: 'slug', event: 'PreToolUse', matcher: 'Write', config: { type: 'command', command: 'echo' },
      });
      expect(res.newGroupIndex).toBe(0);
      expect((await readJson(settings())).hooks.PreToolUse).toEqual([{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo' }] }]);
    });

    it('a user hook copies into the project', async () => {
      await fs.writeFile(path.join(userRoot, 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'u' }] }] } }));
      await harnessHookService.copyHook({
        sourceScope: 'user', sourceEvent: 'Stop', sourceGroupIndex: 0, sourceHookIndex: 0,
        targetScope: 'project', targetProjectSlug: 'slug', onConflict: 'duplicate', acknowledgedWarning: true,
      });
      expect((await readJson(settings())).hooks.Stop[0].hooks[0]).toMatchObject({ command: 'u' });
    });

    it('a new hook saved to the local file creates .claude/settings.local.json', async () => {
      await fs.writeFile(path.join(projectRoot, '.gitignore'), '**/.claude/**/*.local.*\n');
      await harnessHookService.writeLocalSibling({ projectSlug: 'slug', event: 'Stop', config: { type: 'command', command: 'c' } });
      expect((await readJson(localSettings())).hooks.Stop[0].hooks[0]).toMatchObject({ command: 'c' });
    });

    it('a file another writer made since the read is still a STALE_WRITE', async () => {
      const realMkdir = fs.mkdir.bind(fs);
      const mkdir = vi.spyOn(fs, 'mkdir').mockImplementationOnce(async (dir, opts) => {
        const made = await realMkdir(dir, opts);
        // The other writer creates the file between the read and the exclusive create.
        await fs.writeFile(settings(), JSON.stringify({ model: 'opus' }));
        return made;
      });
      await expect(harnessHookService.createHook({
        scope: 'project', projectSlug: 'slug', event: 'Stop', config: { type: 'command', command: 'x' },
      })).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
      expect(mkdir).toHaveBeenCalled();
      expect(await readJson(settings())).toEqual({ model: 'opus' });
    });
  });
});
