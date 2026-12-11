/**
 * RU-10.1.2 v2 verify23 regressions — #30 (owner answer Q15 ⓐ, 2026-11-17): a form save
 * keeps a form field whose meaning it does not change as the user wrote it — a spelled-out
 * default (`"type":"stdio"`, empty `args` / `env` / `headers`) stays, an omitted one is not
 * added — and `enabled`, which the form has no switch for, stays unless a request carries it.
 * The client's Raw view applies the same rule (McpEditor.ru1012v2verify23.test.tsx — same cases).
 * Real files under temp dirs; the project via a mocked `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import type { HarnessMcpServerConfig } from '@hammoc/shared';
import { harnessMcpService, resolveSourceLocation } from '../harnessMcpService.js';
import { projectService } from '../projectService.js';

describe('MCP form save keeps same-meaning keys — RU-10.1.2 v2 verify23 #30', () => {
  let userRoot: string;
  let projectRoot: string;
  let engineRoot: string;
  const projectMcp = () => path.join(projectRoot, '.mcp.json');

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpv23-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpv23-project-'));
    engineRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpv23-engine-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = path.join(engineRoot, '.claude.json');
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE;
    vi.restoreAllMocks();
    for (const dir of [userRoot, projectRoot, engineRoot]) await fs.rm(dir, { recursive: true, force: true });
  });

  async function formSave(entry: Record<string, unknown>, config: HarnessMcpServerConfig): Promise<unknown> {
    await fs.writeFile(projectMcp(), JSON.stringify({ mcpServers: { s: entry } }, null, 2));
    const source = await resolveSourceLocation({ scope: 'project', name: 's', projectSlug: 'slug' });
    await harnessMcpService.updateServer(source, 's', { config });
    return JSON.parse(await fs.readFile(projectMcp(), 'utf-8')).mcpServers.s;
  }

  it.each<[string, Record<string, unknown>, HarnessMcpServerConfig, Record<string, unknown>]>([
    [
      'stdio — spelled-out type, empty args and env stay',
      { type: 'stdio', command: 'node', args: [], env: {}, timeout: 5000 },
      { command: 'node2' },
      { type: 'stdio', command: 'node2', args: [], env: {}, timeout: 5000 },
    ],
    [
      'http — empty headers and env, enabled:true stay',
      { type: 'http', url: 'https://a', headers: {}, env: {}, enabled: true },
      { type: 'http', url: 'https://a2' },
      { type: 'http', url: 'https://a2', headers: {}, env: {}, enabled: true },
    ],
    [
      'sse — enabled:false stays',
      { type: 'sse', url: 'https://b', enabled: false },
      { type: 'sse', url: 'https://b2' },
      { type: 'sse', url: 'https://b2', enabled: false },
    ],
    [
      'an omitted type is not written',
      { command: 'node' },
      { type: 'stdio', command: 'node2' },
      { command: 'node2' },
    ],
    [
      'stdio → sse drops command and args, writes type',
      { type: 'stdio', command: 'node', args: ['x'], timeout: 5000 },
      { type: 'sse', url: 'https://c' },
      { type: 'sse', url: 'https://c', timeout: 5000 },
    ],
    [
      'clearing every argument drops args',
      { command: 'node', args: ['x', 'y'] },
      { command: 'node' },
      { command: 'node' },
    ],
    [
      'a request that carries enabled changes it',
      { command: 'node', enabled: true },
      { command: 'node', enabled: false },
      { command: 'node', enabled: false },
    ],
  ])('%s', async (_name, entry, config, expected) => {
    expect(await formSave(entry, config)).toEqual(expected);
  });

  it('a new server takes the form fields as sent — a sent type stays', async () => {
    await fs.writeFile(projectMcp(), JSON.stringify({ mcpServers: {} }, null, 2));
    const source = await resolveSourceLocation({ scope: 'project', name: 'n', projectSlug: 'slug' });
    await harnessMcpService.updateServer(source, 'n', { config: { type: 'stdio', command: 'node', args: ['x'] } });
    expect(JSON.parse(await fs.readFile(projectMcp(), 'utf-8')).mcpServers.n).toEqual({ type: 'stdio', command: 'node', args: ['x'] });
  });
});
