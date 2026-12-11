/**
 * RU-10.1.2 v2 verify10 regressions — #18 (owner answer ⓐ, 2026-11-06): the engine
 * reads `.mcp.json` and the settings files as strict JSON and skips a file with a
 * comment or a trailing comma whole. Hammoc reads them the engine's way: such a
 * file's values are not shown as in effect (the panels list it as `engineSkipped`),
 * Hammoc does not edit it in place (HARNESS_ENGINE_UNREADABLE), and "rewrite in the
 * engine's format" takes the comments and trailing commas out — nothing else.
 * A strict file reads and writes as before.
 * Real files under temp dirs; the project via a mocked `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { HARNESS_ERRORS, createDefaultContextBuilderManifest } from '@hammoc/shared';

const engine = vi.hoisted(() => ({ outputStyle: 'default' }));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(() => ({
    initializationResult: () =>
      Promise.resolve({ output_style: engine.outputStyle, available_output_styles: ['default', 'Learning', 'Concise'] }),
    return: async () => undefined,
  })),
}));

vi.mock('../../utils/bundledBinaryModelSupport.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/bundledBinaryModelSupport.js')>()),
  resolveBundledBinaryPath: () => '/bundled/claude',
}));

import { parseEngineJson, toEngineJson } from '../../utils/engineJson.js';
import { harnessMcpService } from '../harnessMcpService.js';
import { harnessHookService } from '../harnessHookService.js';
import { harnessPluginService } from '../harnessPluginService.js';
import { harnessOutputStyleService } from '../harnessOutputStyleService.js';
import { harnessTranscriptRetentionService } from '../harnessTranscriptRetentionService.js';
import { patchPermissionSettings, readPermissionSettings } from '../harnessPermissionsService.js';
import { normalizeEngineJsonFile } from '../harnessEngineJsonService.js';
import { contextBuilderService } from '../contextBuilderService.js';
import { projectService } from '../projectService.js';

const UNREADABLE = { code: HARNESS_ERRORS.HARNESS_ENGINE_UNREADABLE.code };
const SLUG = 'slug';
const COMMENTED_MCP = '{\n  // project servers\n  "mcpServers": {\n    "a": { "command": "node", "args": ["a.js",], },\n  },\n}\n';

describe('engine-read JSON files — RU-10.1.2 v2 verify10 #18', () => {
  let userRoot: string;
  let projectRoot: string;
  let engineRoot: string;
  let hammocHome: string;
  const projectMcp = () => path.join(projectRoot, '.mcp.json');
  const projectSettings = () => path.join(projectRoot, '.claude', 'settings.json');
  const localSettings = () => path.join(projectRoot, '.claude', 'settings.local.json');
  const userSettings = () => path.join(userRoot, 'settings.json');
  const write = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text, 'utf-8');
  };

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ejson-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ejson-project-'));
    engineRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ejson-engine-'));
    hammocHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ejson-hammoc-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = path.join(engineRoot, '.claude.json');
    process.env.HAMMOC_HOME_OVERRIDE = hammocHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
    engine.outputStyle = 'default';
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE;
    delete process.env.HAMMOC_HOME_OVERRIDE;
    vi.restoreAllMocks();
    for (const dir of [userRoot, projectRoot, engineRoot, hammocHome]) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  describe('the engine form', () => {
    it('reads strict JSON as the engine does; JSONC is a file the engine skips', () => {
      expect(parseEngineJson('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
      expect(parseEngineJson('﻿{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
      expect(parseEngineJson('  ')).toEqual({ ok: true, value: undefined });
      expect(parseEngineJson('{"a":1,}')).toEqual({ ok: false, engineSkipped: true });
      expect(parseEngineJson('{ // c\n"a":1}')).toEqual({ ok: false, engineSkipped: true });
      expect(parseEngineJson('{"a":')).toEqual({ ok: false, engineSkipped: false });
    });

    it('rewriting takes out comments and trailing commas only', () => {
      const source = '﻿{\n  // a comment line\n  "url": "http://x//y, z", /* inline */\n  "list": [1, 2,],\n  "o": { "k": true, },\n}\n';
      const out = toEngineJson(source);
      expect(out).toBe('﻿{\n  "url": "http://x//y, z",\n  "list": [1, 2],\n  "o": { "k": true }\n}\n');
      expect(JSON.parse(out.slice(1))).toEqual({ url: 'http://x//y, z', list: [1, 2], o: { k: true } });
      expect(() => toEngineJson('{"a":')).toThrow(expect.objectContaining({ code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code }));
    });
  });

  describe('MCP panel', () => {
    it('a commented project .mcp.json gives no card, is listed as skipped and is not edited in place', async () => {
      await write(projectMcp(), COMMENTED_MCP);
      const list = await harnessMcpService.listCards(SLUG);
      expect(list.cards).toEqual([]);
      expect(list.engineSkipped).toEqual([expect.objectContaining({ target: 'project-mcp', projectSlug: SLUG, absoluteFile: projectMcp() })]);

      const source = { scope: 'project' as const, absoluteFile: projectMcp(), projectSlug: SLUG, sourceFileKind: 'mcp.json' as const };
      await expect(harnessMcpService.updateServer(source, 'a', { config: { command: 'node' } })).rejects.toMatchObject(UNREADABLE);
      await expect(harnessMcpService.copyServer({
        sourceScope: 'project', sourceName: 'x', sourceProjectSlug: SLUG, targetScope: 'project', targetName: 'b',
        targetProjectSlug: SLUG, onConflict: 'skip',
      } as never)).rejects.toMatchObject(UNREADABLE);
      expect(await fs.readFile(projectMcp(), 'utf-8')).toBe(COMMENTED_MCP);
    });

    it('rewriting it in the engine form brings the servers back with the same values', async () => {
      await write(projectMcp(), COMMENTED_MCP);
      const [skipped] = (await harnessMcpService.listCards(SLUG)).engineSkipped!;
      const res = await normalizeEngineJsonFile({ target: 'project-mcp', projectSlug: SLUG, expectedVersion: skipped.version });
      expect(res).toMatchObject({ success: true, changed: true });
      const text = await fs.readFile(projectMcp(), 'utf-8');
      expect(JSON.parse(text)).toEqual({ mcpServers: { a: { command: 'node', args: ['a.js'] } } });
      const list = await harnessMcpService.listCards(SLUG);
      expect(list.cards.map((c) => [c.name, c.activeScope, c.enabled])).toEqual([['a', 'project', true]]);
      expect(list.engineSkipped).toEqual([]);
    });

    it('a rewrite of content changed since it was listed is a STALE_WRITE', async () => {
      await write(projectMcp(), COMMENTED_MCP);
      await expect(normalizeEngineJsonFile({ target: 'project-mcp', projectSlug: SLUG, expectedVersion: 'other' }))
        .rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
      expect(await fs.readFile(projectMcp(), 'utf-8')).toBe(COMMENTED_MCP);
    });

    it('a strict project .mcp.json reads and saves as before', async () => {
      await write(projectMcp(), JSON.stringify({ mcpServers: { a: { command: 'node' } } }, null, 2));
      const list = await harnessMcpService.listCards(SLUG);
      expect(list.cards.map((c) => c.name)).toEqual(['a']);
      const source = { scope: 'project' as const, absoluteFile: projectMcp(), projectSlug: SLUG, sourceFileKind: 'mcp.json' as const };
      await harnessMcpService.updateServer(source, 'a', { config: { command: 'deno' } });
      expect(JSON.parse(await fs.readFile(projectMcp(), 'utf-8')).mcpServers.a.command).toBe('deno');
    });

    it("a plugin's MCP file with a trailing comma gives no card and is reported malformed", async () => {
      const plugin = path.join(userRoot, 'plugins', 'cache', 'mkt', 'plug', 'v1');
      await write(path.join(userRoot, 'plugins', 'installed_plugins.json'), JSON.stringify({
        version: 2, plugins: { 'plug@mkt': [{ scope: 'user', installPath: plugin, version: 'v1' }] },
      }));
      await write(userSettings(), JSON.stringify({ enabledPlugins: { 'plug@mkt': true } }));
      await write(path.join(plugin, '.mcp.json'), '{ "p": { "command": "p" }, }');
      const list = await harnessMcpService.listCards();
      expect(list.cards).toEqual([]);
      expect(list.malformed).toEqual([expect.objectContaining({ scope: 'plugin', serverName: '*', reason: expect.stringContaining('engine skips') })]);
    });
  });

  describe('hook panel', () => {
    it('a commented project settings.json gives no hook card, is listed as skipped and takes no new hook', async () => {
      const text = '{\n  // hooks\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "p" }] }] }\n}\n';
      await write(projectSettings(), text);
      await write(userSettings(), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'u' }] }] } }));
      const list = await harnessHookService.listCards(SLUG);
      expect(list.cardsByEvent.Stop.map((c) => c.scope)).toEqual(['user']);
      expect(list.engineSkipped).toEqual([expect.objectContaining({ target: 'project-settings', projectSlug: SLUG, absoluteFile: projectSettings() })]);
      await expect(harnessHookService.createHook({ scope: 'project', projectSlug: SLUG, event: 'Stop', config: { type: 'command', command: 'n' } }))
        .rejects.toMatchObject(UNREADABLE);
      expect(await fs.readFile(projectSettings(), 'utf-8')).toBe(text);

      await normalizeEngineJsonFile({ target: 'project-settings', projectSlug: SLUG });
      const after = await harnessHookService.listCards(SLUG);
      expect(after.cardsByEvent.Stop.map((c) => c.scope)).toEqual(['project', 'user']);
      expect(after.engineSkipped).toEqual([]);
    });
  });

  describe('plugin panel', () => {
    it("a commented settings file's enabledPlugins turn nothing on, and its toggle is refused", async () => {
      const plugin = path.join(userRoot, 'plugins', 'cache', 'mkt', 'plug', 'v1');
      await write(path.join(userRoot, 'plugins', 'installed_plugins.json'), JSON.stringify({
        version: 2, plugins: { 'plug@mkt': [{ scope: 'user', installPath: plugin, version: 'v1' }] },
      }));
      await write(userSettings(), '{\n  // on\n  "enabledPlugins": { "plug@mkt": true }\n}\n');
      const list = await harnessPluginService.listCards();
      expect(list.cards[0]).toMatchObject({ key: 'plug@mkt', enabled: false });
      expect(list.engineSkipped).toEqual([expect.objectContaining({ target: 'user-settings', absoluteFile: userSettings() })]);
      await expect(harnessPluginService.toggleEnabled({ key: 'plug@mkt', enabled: false })).rejects.toMatchObject(UNREADABLE);

      await normalizeEngineJsonFile({ target: 'user-settings' });
      expect((await harnessPluginService.listCards()).cards[0]).toMatchObject({ enabled: true });
    });
  });

  describe('permission rules (MCP harness tools)', () => {
    it('a commented settings file applies none of its rules and takes no write', async () => {
      const text = '{ "permissions": { "allow": ["Bash(ls)"], }, }';
      await write(localSettings(), text);
      const read = await readPermissionSettings('local', SLUG);
      expect(read).toMatchObject({ exists: true, engineSkipped: true });
      expect(read.permissions).toBeUndefined();
      await expect(patchPermissionSettings({ scope: 'local', projectSlug: SLUG, permissions: { deny: ['Bash(rm)'] } }))
        .rejects.toMatchObject(UNREADABLE);
      expect(await fs.readFile(localSettings(), 'utf-8')).toBe(text);
    });
  });

  describe('transcript retention panel', () => {
    it('a commented user file reads as unparseable and skipped, a commented project file is no override', async () => {
      await write(userSettings(), '{ "cleanupPeriodDays": 7, // a week\n}');
      await write(projectSettings(), '{ "cleanupPeriodDays": 3, }');
      const res = await harnessTranscriptRetentionService.get(SLUG);
      expect(res.userDays).toBeUndefined();
      expect(res.userFileInvalid).toBe(true);
      expect(res.overrides).toEqual([]);
      expect(res.engineSkipped!.map((f) => f.target)).toEqual(['user-settings', 'project-settings']);
      await expect(harnessTranscriptRetentionService.update({ days: 14 }, SLUG)).rejects.toMatchObject(UNREADABLE);

      await normalizeEngineJsonFile({ target: 'user-settings' });
      expect(await harnessTranscriptRetentionService.get(SLUG)).toMatchObject({ userDays: 7, userFileInvalid: false });
    });
  });

  describe('output style panel', () => {
    it('a commented settings.local.json is not the file that set the style, and takes no apply', async () => {
      await write(localSettings(), '{\n  // keep me\n  "outputStyle": "Learning"\n}\n');
      await write(projectSettings(), JSON.stringify({ outputStyle: 'Concise' }));
      engine.outputStyle = 'Concise';
      const res = await harnessOutputStyleService.list(SLUG);
      const local = res.settings.find((s) => s.target === 'local')!;
      expect(local).toMatchObject({ engineSkipped: true });
      expect(local.value).toBeUndefined();
      expect(res.configured).toEqual({ value: 'Concise', target: 'project' });
      expect(res.engineSkipped).toEqual([expect.objectContaining({ target: 'local-settings', projectSlug: SLUG })]);
      await expect(harnessOutputStyleService.apply({ target: 'local', style: 'Concise' }, SLUG)).rejects.toMatchObject(UNREADABLE);
    });
  });

  describe('context builder', () => {
    it('does not add its SessionStart entry to a commented settings.json the engine skips', async () => {
      const text = '{\n  // shared settings\n  "hooks": {}\n}\n';
      await write(projectSettings(), text);
      await expect(contextBuilderService.writeManifest(SLUG, { ...createDefaultContextBuilderManifest(), enabled: true }))
        .rejects.toMatchObject(UNREADABLE);
      expect(await fs.readFile(projectSettings(), 'utf-8')).toBe(text);
      // Nothing is saved — the manifest never reads "on" without its entry.
      await expect(fs.stat(path.join(projectRoot, '.hammoc', 'context-builder.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });
});
