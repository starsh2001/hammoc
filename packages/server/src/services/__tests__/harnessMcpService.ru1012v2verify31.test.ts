/**
 * RU-10.1.2 v2 verify31 신규-A regressions for the MCP panel service: turning a server off
 * moves it into a backup file whose folder may not exist yet — a project-scope server lives
 * in the root `.mcp.json`, so a project without `.claude/` still shows it with a switch.
 * The backup write makes the folder on its first write for every scope (harnessService.write
 * never mkdirs), as the hook writes do since #23.
 * Real files under temp dirs: the harness root via HAMMOC_HARNESS_HOME_OVERRIDE, the engine's
 * file via HAMMOC_ENGINE_CONFIG_OVERRIDE, the project via a mocked
 * `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { harnessMcpService, resolveSourceLocation } from '../harnessMcpService.js';
import { projectService } from '../projectService.js';
import { engineProjectKey } from '../../utils/harnessPaths.js';

describe('harnessMcpService — RU-10.1.2 v2 verify31', () => {
  let userRoot: string;
  let projectRoot: string;
  let engineRoot: string;
  const engine = () => path.join(engineRoot, '.claude.json');
  const projectMcp = () => path.join(projectRoot, '.mcp.json');
  const projectBackup = () => path.join(projectRoot, '.claude', 'mcp.disabled.json');
  const localBackup = () => path.join(userRoot, 'local-disabled', 'slug', 'mcp.disabled.json');
  const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));
  const exists = (file: string) => fs.access(file).then(() => true, () => false);
  const servers = { zt1: { command: 'node', args: ['a.js'] }, zt2: { command: 'node', args: ['b.js'] } };

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpv31-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpv31-project-'));
    engineRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpv31-engine-'));
    // No `.claude/` in the project — the shape a project with only a root `.mcp.json` has.
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = engine();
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

  it('신규-A: a project server is turned off without `.claude/` (the backup folder is made) and back on', async () => {
    await fs.writeFile(projectMcp(), JSON.stringify({ mcpServers: servers }, null, 2));
    let source = await resolveSourceLocation({ scope: 'project', name: 'zt1', projectSlug: 'slug' });
    await harnessMcpService.updateServer(source, 'zt1', { enabled: false });
    expect((await readJson(projectBackup())).mcpServers).toEqual({ zt1: servers.zt1 });
    expect((await readJson(projectMcp())).mcpServers).toEqual({ zt2: servers.zt2 });
    let card = (await harnessMcpService.listCards('slug')).cards.find((c) => c.name === 'zt1')!;
    expect(card).toMatchObject({ activeScope: 'project', enabled: false });

    source = await resolveSourceLocation({ scope: 'project', name: 'zt1', projectSlug: 'slug' });
    expect(path.resolve(source.absoluteFile)).toBe(path.resolve(projectBackup()));
    await harnessMcpService.updateServer(source, 'zt1', { enabled: true, expectedMtime: card.sources[0].mtime, expectedVersion: card.sources[0].version });
    expect((await readJson(projectMcp())).mcpServers).toEqual({ zt2: servers.zt2, zt1: servers.zt1 });
    expect((await readJson(projectBackup())).mcpServers).toEqual({});
    card = (await harnessMcpService.listCards('slug')).cards.find((c) => c.name === 'zt1')!;
    expect(card.enabled).toBe(true);
  });

  it('신규-A: a local server turned off still makes its local-disabled/<slug>/ folder on this PC', async () => {
    await fs.writeFile(engine(), JSON.stringify({ projects: { [engineProjectKey(projectRoot)]: { mcpServers: { s: { command: 'a' } } } } }, null, 2));
    const source = await resolveSourceLocation({ scope: 'local', name: 's', projectSlug: 'slug' });
    await harnessMcpService.updateServer(source, 's', { enabled: false });
    expect((await readJson(localBackup())).mcpServers.s).toEqual({ command: 'a' });
    expect(await exists(path.join(projectRoot, '.claude'))).toBe(false);
  });

  it('신규-A: a backup another writer makes after the folder is made is a STALE_WRITE, `.mcp.json` untouched', async () => {
    const mcpText = JSON.stringify({ mcpServers: servers }, null, 2);
    await fs.writeFile(projectMcp(), mcpText);
    const outside = JSON.stringify({ mcpServers: { other: { command: 'x' } } }, null, 2);
    const realMkdir = fs.mkdir;
    vi.spyOn(fs, 'mkdir').mockImplementation((async (...args: Parameters<typeof fs.mkdir>) => {
      const made = await realMkdir(...args);
      if (path.resolve(String(args[0])) === path.resolve(path.dirname(projectBackup()))) {
        await fs.writeFile(projectBackup(), outside);
      }
      return made;
    }) as typeof fs.mkdir);
    const source = await resolveSourceLocation({ scope: 'project', name: 'zt1', projectSlug: 'slug' });
    await expect(
      harnessMcpService.updateServer(source, 'zt1', { enabled: false }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(await fs.readFile(projectMcp(), 'utf-8')).toBe(mcpText);
    expect(await fs.readFile(projectBackup(), 'utf-8')).toBe(outside);
  });
});
