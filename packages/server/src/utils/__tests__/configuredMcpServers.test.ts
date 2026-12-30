import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expandEnvVars, readConfiguredMcpServers, toAttachableConfig } from '../configuredMcpServers.js';
import { engineProjectKey } from '../harnessPaths.js';

// ISSUE-192: the servers "reload MCP" attaches — read from the settings like the engine reads them.
describe('readConfiguredMcpServers (ISSUE-192)', () => {
  let root: string;
  let project: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cfg-mcp-'));
    project = path.join(root, 'proj');
    await fs.mkdir(path.join(project, '.claude'), { recursive: true });
    await fs.mkdir(path.join(root, 'home'), { recursive: true });
    for (const k of ['HAMMOC_HARNESS_HOME_OVERRIDE', 'HAMMOC_ENGINE_CONFIG_OVERRIDE', 'ISSUE192_TOKEN']) saved[k] = process.env[k];
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = path.join(root, 'home');
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = path.join(root, 'claude.json');
    process.env.ISSUE192_TOKEN = 'secret';
  });

  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  it('merges user, approved project and local servers — local wins a name; unapproved .mcp.json servers stay out', async () => {
    await fs.writeFile(path.join(root, 'claude.json'), JSON.stringify({
      mcpServers: { shared: { type: 'http', url: 'https://user.example/mcp' }, userOnly: { command: 'npx', args: ['x'] } },
      projects: {
        [engineProjectKey(project)]: {
          mcpServers: { shared: { type: 'http', url: 'https://local.example/mcp' } },
          enabledMcpjsonServers: ['approved'],
        },
      },
    }));
    await fs.writeFile(path.join(project, '.mcp.json'), JSON.stringify({
      mcpServers: {
        approved: { type: 'sse', url: 'https://approved.example/sse', headers: { Authorization: 'Bearer ${ISSUE192_TOKEN}' } },
        unapproved: { type: 'http', url: 'https://nope.example/mcp' },
      },
    }));
    const servers = await readConfiguredMcpServers(project);
    expect(servers).toEqual({
      shared: { type: 'http', url: 'https://local.example/mcp' },
      userOnly: { command: 'npx', args: ['x'] },
      approved: { type: 'sse', url: 'https://approved.example/sse', headers: { Authorization: 'Bearer secret' } },
    });
  });

  it('enableAllProjectMcpServers in the project settings approves every .mcp.json server except the disabled ones', async () => {
    await fs.writeFile(path.join(project, '.claude', 'settings.local.json'), JSON.stringify({
      enableAllProjectMcpServers: true,
      disabledMcpjsonServers: ['off'],
    }));
    await fs.writeFile(path.join(project, '.mcp.json'), JSON.stringify({
      mcpServers: { on: { type: 'http', url: 'https://on.example/mcp' }, off: { type: 'http', url: 'https://off.example/mcp' } },
    }));
    expect(Object.keys(await readConfiguredMcpServers(project))).toEqual(['on']);
  });

  it('works with no settings files at all', async () => {
    expect(await readConfiguredMcpServers(project)).toEqual({});
  });
});

describe('toAttachableConfig / expandEnvVars (ISSUE-192)', () => {
  it('skips turned-off entries and transports a running engine cannot attach, and drops the enabled flag', () => {
    expect(toAttachableConfig({ type: 'http', url: 'https://a', enabled: false })).toBeNull();
    expect(toAttachableConfig({ type: 'ws', url: 'wss://a' })).toBeNull();
    expect(toAttachableConfig({ type: 'stdio' })).toBeNull();
    expect(toAttachableConfig({ type: 'http', url: 'https://a', enabled: true })).toEqual({ type: 'http', url: 'https://a' });
  });

  it('expands ${VAR} and ${VAR:-default}, leaving an unknown one as written', () => {
    expect(expandEnvVars({ a: '${X}', b: ['${Y:-fallback}'], c: '${UNSET_ISSUE192}' }, { X: '1' })).toEqual({ a: '1', b: ['fallback'], c: '${UNSET_ISSUE192}' });
  });
});
