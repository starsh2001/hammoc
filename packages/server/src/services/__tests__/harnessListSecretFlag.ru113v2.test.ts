/**
 * RU-11.3 v2 #21 — Story 30.1 AC4.e: a card whose project / local entry holds what the
 * shared secret heuristic reads as a secret carries `hasSecret`, so the workbench can show
 * the lock on a local or ignored card (a shared one is blocked at save). Real files under
 * temp dirs, as in harnessHookService.ru113v2 / harnessMcpService.ru1112v2.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessHookService } from '../harnessHookService.js';
import { harnessMcpService } from '../harnessMcpService.js';
import { harnessCommandService } from '../harnessCommandService.js';
import { harnessAgentService } from '../harnessAgentService.js';
import { projectService } from '../projectService.js';

const TOKEN = 'Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789';

describe('RU-11.3 v2 #21 — hasSecret on list cards', () => {
  let userRoot: string;
  let projectRoot: string;
  const claudeFile = (...p: string[]) => path.join(projectRoot, '.claude', ...p);

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'list113-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'list113-project-'));
    await fs.mkdir(claudeFile('commands'), { recursive: true });
    await fs.mkdir(claudeFile('agents'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = path.join(userRoot, 'engine.claude.json');
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(userRoot, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  it('hooks: the local hook with a token is flagged, the plain one is not', async () => {
    await fs.writeFile(claudeFile('settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } }));
    await fs.writeFile(claudeFile('settings.local.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `curl -H "Authorization: ${TOKEN}" x` }] }] } }));
    const cards = (await harnessHookService.listCards('slug')).cardsByEvent.Stop;
    expect(cards.find((c) => c.scope === 'local')?.hasSecret).toBe(true);
    expect(cards.find((c) => c.scope === 'project')?.hasSecret).toBeUndefined();
  });

  it('MCP: the project source with a token header is flagged, the user one is not', async () => {
    await fs.writeFile(path.join(projectRoot, '.mcp.json'), JSON.stringify({ mcpServers: { p: { type: 'sse', url: 'https://a', headers: { Authorization: TOKEN } } } }));
    await fs.writeFile(process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE!, JSON.stringify({ mcpServers: { u: { type: 'sse', url: 'https://b', headers: { Authorization: TOKEN } } } }));
    const cards = (await harnessMcpService.listCards('slug')).cards;
    expect(cards.find((c) => c.name === 'p')?.sources[0]).toMatchObject({ scope: 'project', hasSecret: true });
    const user = cards.find((c) => c.name === 'u')?.sources[0];
    expect(user?.scope).toBe('user');
    expect(user?.hasSecret).toBeUndefined();
  });

  it('commands: a project command whose body holds a token is flagged', async () => {
    await fs.writeFile(claudeFile('commands', 'leak.md'), `---\ndescription: d\n---\nRun with ${TOKEN}\n`);
    await fs.writeFile(claudeFile('commands', 'plain.md'), '---\ndescription: d\n---\nNothing here\n');
    const cards = (await harnessCommandService.listCards('slug')).cards.filter((c) => c.scope === 'project');
    expect(cards.find((c) => c.relativePath === 'leak.md')?.hasSecret).toBe(true);
    expect(cards.find((c) => c.relativePath === 'plain.md')?.hasSecret).toBeUndefined();
  });

  it('agents: a project agent whose body holds a token is flagged', async () => {
    await fs.writeFile(claudeFile('agents', 'leak.md'), `---\nname: leak\ndescription: d\n---\nUse ${TOKEN}\n`);
    await fs.writeFile(claudeFile('agents', 'plain.md'), '---\nname: plain\ndescription: d\n---\nNothing here\n');
    const cards = (await harnessAgentService.listCards('slug')).cards.filter((c) => c.scope === 'project');
    expect(cards.find((c) => c.name === 'leak')?.hasSecret).toBe(true);
    expect(cards.find((c) => c.name === 'plain')?.hasSecret).toBeUndefined();
  });
});
