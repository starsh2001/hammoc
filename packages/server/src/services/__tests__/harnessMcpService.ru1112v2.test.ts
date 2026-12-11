/**
 * RU-11.1.2 v2 #7 regression — an sse server's headers survive a form save. The engine
 * sends headers on sse servers as well as http ones, so the request schema and the
 * service's shape check accept them there (ws / stdio still refuse them).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessMcpService, resolveSourceLocation } from '../harnessMcpService.js';
import { projectService } from '../projectService.js';
import { mcpConfigSchema } from '../../utils/harnessRequestSchemas.js';

describe('harnessMcpService — RU-11.1.2 v2 #7', () => {
  let userRoot: string;
  let projectRoot: string;
  const projectMcp = () => path.join(projectRoot, '.mcp.json');

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1112-mcp-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1112-mcp-proj-'));
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    // The engine's ~/.claude.json, in the project's temp folder (outside the harness root).
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = path.join(projectRoot, 'engine.claude.json');
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE;
    await fs.rm(userRoot, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  it('the request schema takes headers on an sse server, not on a ws one', () => {
    expect(mcpConfigSchema.safeParse({ type: 'sse', url: 'https://a', headers: { A: 'b' } }).success).toBe(true);
    expect(mcpConfigSchema.safeParse({ type: 'ws', url: 'wss://a', headers: { A: 'b' } }).success).toBe(false);
  });

  it('a form save of an sse server writes its headers', async () => {
    await fs.writeFile(projectMcp(), JSON.stringify({ mcpServers: { s: { type: 'sse', url: 'https://a', headers: { Authorization: 'Bearer ${T}' } } } }, null, 2));
    const source = await resolveSourceLocation({ scope: 'project', name: 's', projectSlug: 'slug' });
    await harnessMcpService.updateServer(source, 's', {
      config: { type: 'sse', url: 'https://b', headers: { Authorization: 'Bearer ${T}' } },
    });
    expect(JSON.parse(await fs.readFile(projectMcp(), 'utf-8')).mcpServers.s).toEqual({
      type: 'sse',
      url: 'https://b',
      headers: { Authorization: 'Bearer ${T}' },
    });
  });
});
