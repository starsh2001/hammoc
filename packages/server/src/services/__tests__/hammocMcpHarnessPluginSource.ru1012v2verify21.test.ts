/**
 * RU-10.1.2 v2 verify21 (verify19 신규-B 잔여 · 신규-A): the Hammoc MCP harness tools find a
 * plugin component again in the install the list showed it from — the install the calling
 * session's project (or the call's `projectSlug`) loads — when they read or copy it. The
 * hook / MCP server reads and copies and the skill / command / agent read and copy are called
 * through their tool handlers with the request an agent sends (no project named for a plugin
 * source), against the real harness services over temp files:
 * - a user install (v1, first) and this project's install (v2): every read and copy gives v2;
 * - a plugin installed for this project only (`project` or `local`): every read and copy works;
 * - a session with no project: the user install, as before;
 * - a named project that is not registered: refused, not silently the user install.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
// The gate's runtime bindings, stubbed as in the other harness tool tests.
vi.mock('../../handlers/websocket.js', () => ({ getActiveStreamMetaByProject: () => [], getSessionCeiling: () => undefined, getSessionPermissionMode: () => undefined }));
vi.mock('../dashboardService.js', () => ({ countRunningRunnerTrees: () => 0, runningRunnerTrees: () => [] }));

import type { GradeGateDeps } from '../hammocMcpGradeGate.js';
import { RUNNER_LAUNCH_TOOL_NAMES, classifyHammocMcpTool, gradeOf } from '../../utils/mcpToolPolicy.js';
import type { McpCallCeiling } from '../../utils/mcpGradePolicy.js';
import {
  HAMMOC_HARNESS_HOOKS_READ_TOOL,
  HAMMOC_HARNESS_HOOK_COPY_TOOL,
  HAMMOC_HARNESS_MCP_SERVERS_READ_TOOL,
  HAMMOC_HARNESS_MCP_SERVER_COPY_TOOL,
  defaultHarnessCodeDeps,
  registerHarnessCodeReadTools,
} from '../hammocMcpHarnessCodeTools.js';
import { registerHarnessCodeWriteTools } from '../hammocMcpHarnessCodeWriteTools.js';
import {
  HAMMOC_HARNESS_ITEM_COPY_TOOL,
  HAMMOC_HARNESS_ITEM_READ_TOOL,
  defaultHarnessDeps,
  registerHarnessReadTools,
} from '../hammocMcpHarnessTools.js';
import { registerHarnessWriteTools } from '../hammocMcpHarnessWriteTools.js';
import { projectService } from '../projectService.js';

type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
type Handler = (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<Res>;

const SLUG = 'proj';
const KEY = 'plug@mkt';
const bypass: McpCallCeiling = { provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const gate: GradeGateDeps = {
  gradeOf,
  isReadTool: (name) => classifyHammocMcpTool(name) === 'read',
  isRunLaunchTool: (name) => RUNNER_LAUNCH_TOOL_NAMES.has(name),
  ceilingOf: () => bypass,
  runningTurnSessions: () => [],
  runningRunnerTrees: () => [],
  getSessionPermissionMode: () => 'bypassPermissions',
  takeRunLevelGrant: () => undefined,
};

describe('Hammoc MCP harness tools find a plugin component in the listed install — RU-10.1.2 v2 verify21', () => {
  let tmpHome: string;
  let tmpProject: string;
  let tmpEngine: string;
  let tools: Map<string, Handler>;
  const installRoot = (v: string) => path.join(tmpHome, 'plugins', 'cache', 'mkt', 'plug', v);
  const write = async (file: string, value: unknown) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  };
  const writeInstall = async (v: string) => {
    const root = installRoot(v);
    await write(path.join(root, '.claude-plugin', 'plugin.json'), { name: 'plug' });
    await write(path.join(root, 'hooks', 'hooks.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: `echo ${v}` }] }] } });
    await write(path.join(root, '.mcp.json'), { mcpServers: { srv: { command: `srv-${v}` } } });
    await write(path.join(root, 'skills', 'sk', 'SKILL.md'), `---\nname: sk\ndescription: skill ${v}\n---\nbody ${v}\n`);
    await write(path.join(root, 'commands', 'cmd.md'), `---\ndescription: command ${v}\n---\nbody ${v}\n`);
    await write(path.join(root, 'agents', 'plug-agent.md'), `---\nname: plug-agent\ndescription: agent ${v}\n---\nbody ${v}\n`);
  };
  const installs = async (entries: Array<{ scope: string; v: string }>) =>
    write(path.join(tmpHome, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: {
        [KEY]: entries.map((e) => ({
          scope: e.scope,
          ...(e.scope === 'user' ? {} : { projectPath: tmpProject }),
          installPath: installRoot(e.v),
          version: e.v,
        })),
      },
    });

  /** Calls a tool's handler as an agent does — from a session bound to this project unless `noProject`. */
  const call = async (name: string, args: Record<string, unknown>, noProject = false) => {
    const ctx = noProject
      ? { sessionId: '00000000-0000-4000-8000-000000000002' }
      : { sessionId: '00000000-0000-4000-8000-000000000001', projectSlug: SLUG, projectPath: tmpProject };
    return tools.get(name)!(args, { authInfo: { extra: { hammoc: ctx } } });
  };
  const ok = (r: Res) => {
    expect(r.isError, r.content[0]?.text).toBeFalsy();
    return r.structuredContent!;
  };

  const readAll = async (noProject = false) => {
    const results: string[] = [];
    if (!noProject) {
      // The hook / MCP read tools need a project for their list too.
      const hook = ok(await call(HAMMOC_HARNESS_HOOKS_READ_TOOL, { hook: { scope: 'plugin', pluginKey: KEY, event: 'Stop', groupIndex: 0, hookIndex: 0 } }));
      results.push((hook.config as { command: string }).command);
      const mcp = ok(await call(HAMMOC_HARNESS_MCP_SERVERS_READ_TOOL, { server: { scope: 'plugin', pluginKey: KEY, fileKind: 'mcp.json', name: 'srv' } }));
      results.push((mcp.config as { command: string }).command);
    }
    for (const args of [
      { kind: 'skill', name: 'sk' },
      { kind: 'command', relativePath: 'cmd.md' },
      { kind: 'agent', name: 'plug-agent' },
    ]) {
      const item = ok(await call(HAMMOC_HARNESS_ITEM_READ_TOOL, { ...args, scope: 'plugin', pluginKey: KEY }, noProject));
      results.push((item.frontmatter as { description: string }).description);
    }
    return results;
  };

  const copyAll = async (noProject = false) => {
    ok(await call(HAMMOC_HARNESS_HOOK_COPY_TOOL, {
      source: { scope: 'plugin', pluginKey: KEY, event: 'Stop', groupIndex: 0, hookIndex: 0 },
      targetScope: 'user', onConflict: 'duplicate', acknowledgedWarning: true,
    }, noProject));
    ok(await call(HAMMOC_HARNESS_MCP_SERVER_COPY_TOOL, {
      source: { scope: 'plugin', pluginKey: KEY, fileKind: 'mcp.json', name: 'srv' },
      targetScope: 'user', targetName: 'srv', onConflict: 'overwrite',
    }, noProject));
    for (const [kind, source] of [
      ['skill', { name: 'sk' }],
      ['command', { relativePath: 'cmd.md' }],
      ['agent', { name: 'plug-agent' }],
    ] as const) {
      ok(await call(HAMMOC_HARNESS_ITEM_COPY_TOOL, { kind, source: { scope: 'plugin', pluginKey: KEY, ...source }, target: { scope: 'user' }, onConflict: 'overwrite' }, noProject));
    }
    const read = (rel: string) => fs.readFile(path.join(tmpHome, rel), 'utf-8');
    return {
      hook: await read('settings.json'),
      mcp: await fs.readFile(path.join(tmpEngine, '.claude.json'), 'utf-8'),
      skill: await read(path.join('skills', 'sk', 'SKILL.md')),
      command: await read(path.join('commands', 'cmd.md')),
      agent: await read(path.join('agents', 'plug-agent.md')),
    };
  };

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv21-user-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv21-project-'));
    tmpEngine = await fs.mkdtemp(path.join(os.tmpdir(), 'plugv21-engine-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = path.join(tmpEngine, '.claude.json');
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
    await writeInstall('v1');
    await writeInstall('v2');
    const projectDeps = {
      resolveProjectBySlug: async (slug: string) => (slug === SLUG ? ({ projectSlug: SLUG, originalPath: tmpProject } as never) : null),
      canonicalProjectSlug: async (slug: string) => slug,
      isRelocating: async () => false,
    };
    tools = new Map();
    const server = { registerTool: (name: string, _config: unknown, handler: Handler) => tools.set(name, handler) } as unknown as McpServer;
    const codeDeps = { ...defaultHarnessCodeDeps(), ...projectDeps };
    const itemDeps = { ...defaultHarnessDeps(), ...projectDeps };
    registerHarnessCodeReadTools(server, codeDeps, gate);
    registerHarnessCodeWriteTools(server, codeDeps, gate);
    registerHarnessReadTools(server, itemDeps, gate);
    registerHarnessWriteTools(server, itemDeps, gate);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
    await fs.rm(tmpEngine, { recursive: true, force: true });
  });

  it('a user install (v1, first) and this project\'s install (v2): the five reads and copies give v2 (verify19 신규-B)', async () => {
    await installs([{ scope: 'user', v: 'v1' }, { scope: 'project', v: 'v2' }]);
    expect(await readAll()).toEqual(['echo v2', 'srv-v2', 'skill v2', 'command v2', 'agent v2']);
    const copied = await copyAll();
    expect(copied.hook).toContain('echo v2');
    expect(copied.mcp).toContain('srv-v2');
    expect(copied.skill).toContain('skill v2');
    expect(copied.command).toContain('body v2');
    expect(copied.agent).toContain('body v2');
  });

  for (const scope of ['project', 'local'] as const) {
    it(`a ${scope}-scope install alone: the five reads and copies find it (verify21 신규-A)`, async () => {
      await installs([{ scope, v: 'v2' }]);
      expect(await readAll()).toEqual(['echo v2', 'srv-v2', 'skill v2', 'command v2', 'agent v2']);
      const copied = await copyAll();
      expect(copied.hook).toContain('echo v2');
      expect(copied.mcp).toContain('srv-v2');
      expect(copied.skill).toContain('skill v2');
      expect(copied.command).toContain('body v2');
      expect(copied.agent).toContain('body v2');
    });
  }

  it('a session with no project: the user install, as before', async () => {
    await installs([{ scope: 'user', v: 'v1' }, { scope: 'project', v: 'v2' }]);
    expect(await readAll(true)).toEqual(['skill v1', 'command v1', 'agent v1']);
    const copied = await copyAll(true);
    expect(copied.hook).toContain('echo v1');
    expect(copied.mcp).toContain('srv-v1');
    expect(copied.skill).toContain('skill v1');
    expect(copied.command).toContain('body v1');
    expect(copied.agent).toContain('body v1');
  });

  it('a named project that is not registered is refused, not read from the user install', async () => {
    await installs([{ scope: 'user', v: 'v1' }]);
    const r = await call(HAMMOC_HARNESS_ITEM_READ_TOOL, { kind: 'skill', scope: 'plugin', name: 'sk', pluginKey: KEY, projectSlug: 'nope' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('nope');
  });
});
