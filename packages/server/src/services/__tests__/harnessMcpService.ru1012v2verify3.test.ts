/**
 * RU-10.1.2 v2 verify3 regressions for the MCP panel service (#3 #7, owner decision ①
 * 2026-10-27): the user scope is `mcpServers` and this project's local scope is
 * `projects[<projectRoot>].mcpServers` of the engine's own ~/.claude.json — the places
 * the engine reads (measured with the bundled CLI) — and servers an earlier build left in
 * `~/.claude/.mcp.json` / `<projectRoot>/.mcp.local.json` move there.
 * Real files under temp dirs: the harness root via HAMMOC_HARNESS_HOME_OVERRIDE, the
 * engine's file via HAMMOC_ENGINE_CONFIG_OVERRIDE, the project via a mocked
 * `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessMcpService, resolveSourceLocation } from '../harnessMcpService.js';
import { projectService } from '../projectService.js';
import { engineProjectKey } from '../../utils/harnessPaths.js';

describe('harnessMcpService — RU-10.1.2 v2 verify3', () => {
  let userRoot: string;
  let projectRoot: string;
  let engineRoot: string;
  const engine = () => path.join(engineRoot, '.claude.json');
  const legacyUser = () => path.join(userRoot, '.mcp.json');
  const legacyLocal = () => path.join(projectRoot, '.mcp.local.json');
  const localBackup = () => path.join(userRoot, 'local-disabled', 'slug', 'mcp.disabled.json');
  const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));
  const key = () => engineProjectKey(projectRoot);
  const exists = (file: string) => fs.access(file).then(() => true, () => false);

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpv3-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpv3-project-'));
    engineRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpv3-engine-'));
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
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

  it('#3: the user servers the engine runs (~/.claude.json mcpServers) are the user cards', async () => {
    await fs.writeFile(engine(), JSON.stringify({ numStartups: 5, mcpServers: { cli: { command: 'node', args: ['x.js'] } } }, null, 2));
    const list = await harnessMcpService.listCards();
    const card = list.cards.find((c) => c.name === 'cli');
    expect(card).toMatchObject({ activeScope: 'user', enabled: true });
    expect(card!.sources[0]).toMatchObject({ scope: 'user', sourceFileKind: 'claude.json', absoluteFile: engine() });
    expect(list.userFileKind).toBe('claude.json');
  });

  it('#3: a server copied to the user scope lands in ~/.claude.json, the engine\'s other keys untouched', async () => {
    await fs.writeFile(engine(), JSON.stringify({ numStartups: 5, projects: { x: { allowedTools: [] } } }, null, 2));
    await fs.writeFile(path.join(projectRoot, '.mcp.json'), JSON.stringify({ mcpServers: { s: { command: 'deno' } } }, null, 2));
    await harnessMcpService.copyServer({
      sourceScope: 'project', sourceProjectSlug: 'slug', sourceName: 's',
      targetScope: 'user', targetName: 's', onConflict: 'overwrite',
    });
    expect(await readJson(engine())).toEqual({ numStartups: 5, projects: { x: { allowedTools: [] } }, mcpServers: { s: { command: 'deno' } } });
    expect(await exists(legacyUser())).toBe(false);
  });

  it('#3: servers an earlier build kept in ~/.claude/.mcp.json move to ~/.claude.json', async () => {
    await fs.writeFile(engine(), JSON.stringify({ mcpServers: { same: { command: 'a' }, clash: { command: 'engine' } } }, null, 2));
    await fs.writeFile(legacyUser(), JSON.stringify({ mcpServers: { moved: { command: 'm' }, same: { command: 'a' }, clash: { command: 'old' } } }, null, 2));
    const list = await harnessMcpService.listCards();
    expect((await readJson(engine())).mcpServers).toEqual({ same: { command: 'a' }, clash: { command: 'engine' }, moved: { command: 'm' } });
    // The clashing one stays where it was and is reported, so the user can settle it.
    expect((await readJson(legacyUser())).mcpServers).toEqual({ clash: { command: 'old' } });
    expect(list.malformed).toContainEqual(expect.objectContaining({ scope: 'user', serverName: 'clash', absoluteFile: legacyUser() }));
    await fs.writeFile(legacyUser(), JSON.stringify({ mcpServers: { last: { command: 'l' } } }, null, 2));
    await harnessMcpService.listCards();
    expect(await exists(legacyUser())).toBe(false);
  });

  it('#7: this project\'s local servers (~/.claude.json projects[root].mcpServers) are listed and win over .mcp.json', async () => {
    await fs.writeFile(path.join(projectRoot, '.mcp.json'), JSON.stringify({ mcpServers: { s: { command: 'shared' } } }, null, 2));
    await fs.writeFile(engine(), JSON.stringify({ projects: { [key()]: { mcpServers: { s: { command: 'local', env: { T: 'secret' } } } } } }, null, 2));
    const card = (await harnessMcpService.listCards('slug')).cards.find((c) => c.name === 's')!;
    expect(card.activeScope).toBe('local');
    expect(card.sources.map((s) => s.scope)).toEqual(['local', 'project']);
    expect(card.sources[0]).toMatchObject({ projectSlug: 'slug', sourceFileKind: 'claude.json', config: { command: 'local' } });
  });

  it('#7: "move to local" lands where the panel and the engine read it, not in .mcp.local.json', async () => {
    await harnessMcpService.writeLocalSibling({ projectSlug: 'slug', name: 'ctx', config: { command: 'node', env: { TOKEN: 'Bearer aaaaaaaaaaaaaaaaaaaaaaaa' } } });
    expect(await exists(legacyLocal())).toBe(false);
    expect((await readJson(engine())).projects[key()].mcpServers.ctx).toEqual({ command: 'node', env: { TOKEN: 'Bearer aaaaaaaaaaaaaaaaaaaaaaaa' } });
    const card = (await harnessMcpService.listCards('slug')).cards.find((c) => c.name === 'ctx');
    expect(card).toMatchObject({ activeScope: 'local', enabled: true });
  });

  it('#7: a local server is edited, turned off into a backup on this PC (never the project folder), back on and deleted', async () => {
    await fs.writeFile(engine(), JSON.stringify({ projects: { [key()]: { mcpServers: { s: { command: 'a', timeout: 9 } } } } }, null, 2));
    let source = await resolveSourceLocation({ scope: 'local', name: 's', projectSlug: 'slug' });
    await harnessMcpService.updateServer(source, 's', { config: { command: 'b' } });
    expect((await readJson(engine())).projects[key()].mcpServers.s).toEqual({ command: 'b', timeout: 9 });

    await harnessMcpService.updateServer(source, 's', { enabled: false });
    expect((await readJson(engine())).projects[key()].mcpServers).toEqual({});
    expect((await readJson(localBackup())).mcpServers.s).toEqual({ command: 'b', timeout: 9 });
    expect(await exists(path.join(projectRoot, '.claude', 'mcp.disabled.json'))).toBe(false);
    let card = (await harnessMcpService.listCards('slug')).cards.find((c) => c.name === 's')!;
    expect(card).toMatchObject({ activeScope: 'local', enabled: false });

    source = await resolveSourceLocation({ scope: 'local', name: 's', projectSlug: 'slug' });
    expect(path.resolve(source.absoluteFile)).toBe(path.resolve(localBackup()));
    await harnessMcpService.updateServer(source, 's', { enabled: true, expectedMtime: card.sources[0].mtime, expectedVersion: card.sources[0].version });
    expect((await readJson(engine())).projects[key()].mcpServers.s).toEqual({ command: 'b', timeout: 9 });
    card = (await harnessMcpService.listCards('slug')).cards.find((c) => c.name === 's')!;
    expect(card.enabled).toBe(true);

    source = await resolveSourceLocation({ scope: 'local', name: 's', projectSlug: 'slug' });
    await harnessMcpService.deleteServer(source, 's', { scope: 'local', projectSlug: 'slug' });
    expect((await readJson(engine())).projects[key()].mcpServers).toEqual({});
  });

  it('#7: servers an earlier build saved in .mcp.local.json move to the local scope', async () => {
    await fs.writeFile(legacyLocal(), JSON.stringify({ mcpServers: { old: { command: 'o', env: { K: 'v' } } } }, null, 2));
    const card = (await harnessMcpService.listCards('slug')).cards.find((c) => c.name === 'old');
    expect(card).toMatchObject({ activeScope: 'local' });
    expect((await readJson(engine())).projects[key()].mcpServers.old).toEqual({ command: 'o', env: { K: 'v' } });
    expect(await exists(legacyLocal())).toBe(false);
  });
});
