/**
 * RU-10.1.2 v2 verdict regressions for the MCP panel service (#2 #6 #8 #10 #11 #15 #16 #17).
 * Real files under temp dirs: the harness root via HAMMOC_HARNESS_HOME_OVERRIDE, the engine's
 * ~/.claude.json (user and local MCP scopes) via HAMMOC_ENGINE_CONFIG_OVERRIDE, the project via a
 * mocked `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { harnessMcpService, resolveSourceLocation } from '../harnessMcpService.js';
import { projectService } from '../projectService.js';
import { contentVersion } from '../../utils/contentVersion.js';
import { sectionVersion } from '../../utils/engineConfigFile.js';
import { engineProjectKey } from '../../utils/harnessPaths.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Run `race` once, right after the first full-text read of `file`. Reads take the mtime and
 * the text through one file handle (RU-15.1 v2 #3), so the race lands when the first handle
 * that read the whole file closes — between the read a patch is built on and its write. (A
 * handle that only sniffed the first bytes for binary content does not count.)
 */
function raceAfterFirstRead(file: string, race: () => Promise<void>): void {
  const realOpen = fs.open;
  let raced = false;
  vi.spyOn(fs, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
    const handle = await realOpen(...args);
    if (path.resolve(String(args[0])) !== path.resolve(file)) return handle;
    let readWhole = false;
    const realReadFile = handle.readFile.bind(handle);
    handle.readFile = ((...a: Parameters<typeof handle.readFile>) => {
      readWhole = true;
      return realReadFile(...a);
    }) as typeof handle.readFile;
    const realClose = handle.close.bind(handle);
    handle.close = async () => {
      await realClose();
      if (readWhole && !raced) {
        raced = true;
        await race();
      }
    };
    return handle;
  }) as typeof fs.open);
}

describe('harnessMcpService — RU-10.1.2 v2', () => {
  let userRoot: string;
  let projectRoot: string;
  let pluginRoot: string;
  const projectMcp = () => path.join(projectRoot, '.mcp.json');
  const projectBackup = () => path.join(projectRoot, '.claude', 'mcp.disabled.json');
  const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));
  const activeOf = async (name: string) => {
    const card = (await harnessMcpService.listCards('slug')).cards.find((c) => c.name === name)!;
    return { card, active: card.sources.find((s) => s.scope === card.activeScope)! };
  };

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp1012-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp1012-project-'));
    pluginRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp1012-plugin-'));
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    // The engine's ~/.claude.json, in a folder of its own.
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = path.join(pluginRoot, '.claude.json');
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(userRoot, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
    await fs.rm(pluginRoot, { recursive: true, force: true });
  });

  it('#2: a turned-off server turns back on with the mtime its card carries', async () => {
    await fs.writeFile(projectMcp(), JSON.stringify({ mcpServers: { s: { command: 'node' } } }, null, 2));
    let { active } = await activeOf('s');
    await harnessMcpService.updateServer(active, 's', { enabled: false, expectedMtime: active.mtime });
    // .mcp.json changes later, so its mtime differs from the backup's.
    await sleep(20);
    await fs.writeFile(projectMcp(), JSON.stringify({ mcpServers: { other: { command: 'x' } } }, null, 2));

    ({ active } = await activeOf('s'));
    expect(active.disabledByBackup).toBe(true);
    // McpPanel sends the active source's mtime — the backup's.
    await harnessMcpService.updateServer(active, 's', { enabled: true, expectedMtime: active.mtime });
    const { card } = await activeOf('s');
    expect(card.enabled).toBe(true);
    expect((await readJson(projectMcp())).mcpServers.s).toEqual({ command: 'node' });
  });

  it('#8: a turned-off server resolves to the backup — read, edit and delete reach it', async () => {
    await fs.writeFile(projectBackup(), JSON.stringify({ mcpServers: { s: { command: 'node' } } }, null, 2));
    await fs.writeFile(projectMcp(), JSON.stringify({ mcpServers: { other: { command: 'x' } } }, null, 2));
    const source = await resolveSourceLocation({ scope: 'project', name: 's', projectSlug: 'slug' });
    expect(path.resolve(source.absoluteFile)).toBe(path.resolve(projectBackup()));

    const read = await harnessMcpService.readServer(source, 's');
    expect(read).toMatchObject({ disabledByBackup: true, config: { command: 'node' } });

    await harnessMcpService.updateServer(source, 's', { config: { command: 'deno' }, expectedMtime: read.mtime });
    expect((await readJson(projectBackup())).mcpServers.s).toEqual({ command: 'deno' });
    expect((await readJson(projectMcp())).mcpServers).not.toHaveProperty('s');

    await harnessMcpService.deleteServer(await resolveSourceLocation({ scope: 'project', name: 's', projectSlug: 'slug' }), 's', { scope: 'project', projectSlug: 'slug' });
    expect((await readJson(projectBackup())).mcpServers).not.toHaveProperty('s');
  });

  it('#8: deleting a name no file holds is not a success', async () => {
    await fs.writeFile(projectMcp(), JSON.stringify({ mcpServers: {} }, null, 2));
    const source = await resolveSourceLocation({ scope: 'project', name: 'ghost', projectSlug: 'slug' });
    await expect(
      harnessMcpService.deleteServer(source, 'ghost', { scope: 'project', projectSlug: 'slug' }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_MCP_NOT_FOUND.code });
  });

  it('#6: a form save keeps the entry fields the form does not edit', async () => {
    await fs.writeFile(projectMcp(), JSON.stringify({ mcpServers: { s: { type: 'http', url: 'https://a', timeout: 30, oauth: { clientId: 'c' } } } }, null, 2));
    const source = await resolveSourceLocation({ scope: 'project', name: 's', projectSlug: 'slug' });
    await harnessMcpService.updateServer(source, 's', { config: { type: 'http', url: 'https://b' } });
    expect((await readJson(projectMcp())).mcpServers.s).toEqual({ type: 'http', url: 'https://b', timeout: 30, oauth: { clientId: 'c' } });
  });

  it('#10: a plugin that is off shows its servers as off', async () => {
    await fs.writeFile(path.join(pluginRoot, '.mcp.json'), JSON.stringify({ ps: { command: 'p' } }));
    await fs.mkdir(path.join(userRoot, 'plugins'), { recursive: true });
    await fs.writeFile(path.join(userRoot, 'plugins', 'installed_plugins.json'), JSON.stringify({
      version: 2, plugins: { 'p@m': [{ scope: 'user', installPath: pluginRoot }] },
    }));
    await fs.writeFile(path.join(userRoot, 'settings.json'), JSON.stringify({ enabledPlugins: {} }));
    expect((await activeOf('ps')).card).toMatchObject({ activeScope: 'plugin', enabled: false });
    await fs.writeFile(path.join(userRoot, 'settings.json'), JSON.stringify({ enabledPlugins: { 'p@m': true } }));
    expect((await activeOf('ps')).card).toMatchObject({ activeScope: 'plugin', enabled: true });
  });

  it('#11: an MCP file with a BOM is listed and edited (comments: v2 #18 — the engine skips the file)', async () => {
    await fs.writeFile(projectMcp(), '﻿{\n  "mcpServers": { "s": { "command": "node" } }\n}\n');
    const list = await harnessMcpService.listCards('slug');
    expect(list.malformed).toEqual([]);
    const source = await resolveSourceLocation({ scope: 'project', name: 's', projectSlug: 'slug' });
    expect((await harnessMcpService.readServer(source, 's')).config).toEqual({ command: 'node' });
    await harnessMcpService.updateServer(source, 's', { config: { command: 'deno' } });
    const text = await fs.readFile(projectMcp(), 'utf-8');
    expect(text.startsWith('﻿')).toBe(true);
    expect(text).toContain('"command": "deno"');
  });

  it('#15: a project .mcp.json save that landed after the read is not overwritten', async () => {
    await fs.writeFile(projectMcp(), JSON.stringify({ mcpServers: { a: { command: 'old-a' }, b: { command: 'old-b' } } }, null, 2));
    const other = JSON.stringify({ mcpServers: { a: { command: 'old-a' }, b: { command: 'new-b' } } }, null, 2);
    raceAfterFirstRead(projectMcp(), async () => {
      // Another device saves server b between this read and the write.
      await fs.writeFile(projectMcp(), other);
      const later = new Date(Date.now() + 60_000);
      await fs.utimes(projectMcp(), later, later);
    });
    const source = { scope: 'project' as const, absoluteFile: projectMcp(), projectSlug: 'slug', sourceFileKind: 'mcp.json' as const };
    await expect(
      harnessMcpService.updateServer(source, 'a', { raw: JSON.stringify({ command: 'new-a' }) }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(await fs.readFile(projectMcp(), 'utf-8')).toBe(other);
  });

  it('#15 → verify3 #3: an engine write that landed after the read is kept, not written away', async () => {
    const engine = process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE!;
    await fs.writeFile(engine, JSON.stringify({ numStartups: 1, mcpServers: { a: { command: 'old-a' } } }, null, 2));
    const other = JSON.stringify({ numStartups: 2, mcpServers: { a: { command: 'old-a' }, b: { command: 'new-b' } } }, null, 2);
    const source = await resolveSourceLocation({ scope: 'user', name: 'a' });
    // The engine (or another device) writes between this read and the write.
    raceAfterFirstRead(engine, async () => { await fs.writeFile(engine, other); });
    await harnessMcpService.updateServer(source, 'a', { raw: JSON.stringify({ command: 'new-a' }) });
    // The edit is redone on the newer text — the other writer's change stays.
    expect(await readJson(engine)).toEqual({ numStartups: 2, mcpServers: { a: { command: 'new-a' }, b: { command: 'new-b' } } });
  });

  it('#16 → verify3 #3: an engine file another writer creates after the read is not overwritten', async () => {
    const engine = process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE!;
    const source = await resolveSourceLocation({ scope: 'user', name: 'a' });
    const realWriteFile = fs.writeFile;
    let created = false;
    vi.spyOn(fs, 'writeFile').mockImplementation((async (...args: Parameters<typeof fs.writeFile>) => {
      if (!created && path.resolve(String(args[0])) === path.resolve(engine)) {
        created = true;
        await realWriteFile(engine, '{ "mcpServers": { "b": { "command": "b" } } }');
      }
      return realWriteFile(...args);
    }) as typeof fs.writeFile);
    await harnessMcpService.updateServer(source, 'a', { config: { command: 'a' } });
    expect((await readJson(engine)).mcpServers).toEqual({ b: { command: 'b' }, a: { command: 'a' } });
  });

  it('#17 → verify3 #3: an unreadable (UTF-16) engine file is never rewritten', async () => {
    const engine = process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE!;
    const utf16 = Buffer.from('﻿{ "mcpServers": { "b": { "command": "b" } } }', 'utf16le');
    await fs.writeFile(engine, utf16);
    const source = { scope: 'user' as const, absoluteFile: engine, sourceFileKind: 'claude.json' as const };
    await expect(
      harnessMcpService.updateServer(source, 'a', { config: { command: 'a' } }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code });
    expect(Buffer.compare(await fs.readFile(engine), utf16)).toBe(0);
  });
});

/**
 * RU-15.1 v2 #3 — MCP server saves carry the content version beside the mtime. An outside write
 * that kept the mtime (coarse-mtime volume) is simulated by restoring the previous mtime.
 */
describe('harnessMcpService — RU-15.1 v2 #3 (content version)', () => {
  let userRoot: string;
  let projectRoot: string;
  const projectMcp = () => path.join(projectRoot, '.mcp.json');
  let engineRoot: string;
  const engine = () => path.join(engineRoot, '.claude.json');
  const engineWith = (section: object) => JSON.stringify({ numStartups: 3, ...section }, null, 2);
  const servers = (command: string) => JSON.stringify({ mcpServers: { a: { command } } }, null, 2);

  /** An outside write that keeps the file's mtime exactly. */
  async function writeKeepingMtime(file: string, text: string): Promise<void> {
    const before = await fs.stat(file);
    await fs.writeFile(file, text);
    await fs.utimes(file, before.atime, before.mtime);
    expect((await fs.stat(file)).mtime.toISOString()).toBe(before.mtime.toISOString());
  }

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp1513-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp1513-project-'));
    engineRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp1513-engine-'));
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

  it('RU-15.1 v2 #3: sources, reads and writes carry the version of the text; a save on it passes', async () => {
    await fs.writeFile(projectMcp(), servers('a1'));
    const card = (await harnessMcpService.listCards('slug')).cards.find((c) => c.name === 'a')!;
    const active = card.sources.find((s) => s.scope === 'project')!;
    expect(active.version).toBe(contentVersion(servers('a1')));
    const source = await resolveSourceLocation({ scope: 'project', name: 'a', projectSlug: 'slug' });
    expect((await harnessMcpService.readServer(source, 'a')).version).toBe(active.version);
    const res = await harnessMcpService.updateServer(source, 'a', { config: { command: 'a2' }, expectedMtime: active.mtime, expectedVersion: active.version });
    expect(res.version).toBe(contentVersion(await fs.readFile(projectMcp(), 'utf-8')));
    await harnessMcpService.updateServer(source, 'a', { config: { command: 'a3' }, expectedMtime: res.mtime, expectedVersion: res.version });
    expect(await fs.readFile(projectMcp(), 'utf-8')).toContain('a3');
  });

  it('RU-15.1 v2 #3: a project .mcp.json edit is refused when the file changed at the same mtime', async () => {
    await fs.writeFile(projectMcp(), servers('a1'));
    const source = await resolveSourceLocation({ scope: 'project', name: 'a', projectSlug: 'slug' });
    const read = await harnessMcpService.readServer(source, 'a');
    const outside = servers('outside');
    await writeKeepingMtime(projectMcp(), outside);
    await expect(
      harnessMcpService.updateServer(source, 'a', { config: { command: 'mine' }, expectedMtime: read.mtime, expectedVersion: read.version }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code, currentMtime: read.mtime, currentVersion: contentVersion(outside) });
    expect(await fs.readFile(projectMcp(), 'utf-8')).toBe(outside);
  });

  it('RU-15.1 v2 #3: a user MCP edit, delete and turn-off are refused when its servers changed at the same mtime', async () => {
    await fs.writeFile(engine(), engineWith({ mcpServers: { a: { command: 'a1' } } }));
    const source = await resolveSourceLocation({ scope: 'user', name: 'a' });
    const read = await harnessMcpService.readServer(source, 'a');
    expect(read.version).toBe(sectionVersion({ a: { command: 'a1' } }));
    const outside = engineWith({ mcpServers: { a: { command: 'outside' } } });
    await writeKeepingMtime(engine(), outside);
    await expect(
      harnessMcpService.updateServer(source, 'a', { raw: JSON.stringify({ command: 'mine' }), expectedMtime: read.mtime, expectedVersion: read.version }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    await expect(
      harnessMcpService.deleteServer(source, 'a', { scope: 'user', expectedMtime: read.mtime, expectedVersion: read.version }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    await expect(
      harnessMcpService.updateServer(source, 'a', { enabled: false, expectedMtime: read.mtime, expectedVersion: read.version }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(await fs.readFile(engine(), 'utf-8')).toBe(outside);
  });

  it('verify3 #3: the engine writing its own keys is no conflict for a user MCP save', async () => {
    await fs.writeFile(engine(), engineWith({ mcpServers: { a: { command: 'a1' } } }));
    const source = await resolveSourceLocation({ scope: 'user', name: 'a' });
    const read = await harnessMcpService.readServer(source, 'a');
    await fs.writeFile(engine(), JSON.stringify({ numStartups: 4, tipsHistory: { x: 1 }, mcpServers: { a: { command: 'a1' } } }, null, 2));
    await harnessMcpService.updateServer(source, 'a', { config: { command: 'mine' }, expectedMtime: read.mtime, expectedVersion: read.version });
    expect(JSON.parse(await fs.readFile(engine(), 'utf-8'))).toEqual({ numStartups: 4, tipsHistory: { x: 1 }, mcpServers: { a: { command: 'mine' } } });
  });

  it('RU-15.1 v2 #3: turning a server back on is refused when its backup changed at the same mtime', async () => {
    const backup = path.join(projectRoot, '.claude', 'mcp.disabled.json');
    await fs.writeFile(backup, servers('off'));
    const card = (await harnessMcpService.listCards('slug')).cards.find((c) => c.name === 'a')!;
    const active = card.sources[0];
    expect(active.disabledByBackup).toBe(true);
    const outside = servers('off-outside');
    await writeKeepingMtime(backup, outside);
    const source = await resolveSourceLocation({ scope: 'project', name: 'a', projectSlug: 'slug' });
    await expect(
      harnessMcpService.updateServer(source, 'a', { enabled: true, expectedMtime: active.mtime, expectedVersion: active.version }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(await fs.readFile(backup, 'utf-8')).toBe(outside);
    await expect(fs.access(projectMcp())).rejects.toThrow();
  });

  it('RU-15.1 v2 #3 → verify3 #7: a local-scope save is refused when the local servers changed at the same mtime', async () => {
    const key = engineProjectKey(projectRoot);
    await fs.writeFile(engine(), engineWith({ projects: { [key]: { mcpServers: { a: { command: 'local1' } } } } }));
    const mtime = (await fs.stat(engine())).mtime.toISOString();
    const outside = engineWith({ projects: { [key]: { mcpServers: { a: { command: 'local-outside' } } } } });
    await writeKeepingMtime(engine(), outside);
    await expect(
      harnessMcpService.writeLocalSibling({ projectSlug: 'slug', name: 'a', config: { command: 'mine' }, expectedMtime: mtime, expectedVersion: sectionVersion({ a: { command: 'local1' } }) }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(await fs.readFile(engine(), 'utf-8')).toBe(outside);
  });

  it("RU-15.1 v2 #3: the project file's own read-modify-write refuses a same-mtime write landing between its read and write", async () => {
    await fs.writeFile(projectMcp(), servers('a1'));
    const outside = JSON.stringify({ mcpServers: { a: { command: 'a1' }, b: { command: 'outside' } } }, null, 2);
    raceAfterFirstRead(projectMcp(), () => writeKeepingMtime(projectMcp(), outside));
    const source = { scope: 'project' as const, absoluteFile: projectMcp(), projectSlug: 'slug', sourceFileKind: 'mcp.json' as const };
    await expect(
      harnessMcpService.updateServer(source, 'a', { raw: JSON.stringify({ command: 'mine' }) }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(await fs.readFile(projectMcp(), 'utf-8')).toBe(outside);
  });

  it('RU-15.1 v2 #3: a guarded user MCP save refuses a same-mtime change of its servers landing between its read and write', async () => {
    await fs.writeFile(engine(), engineWith({ mcpServers: { a: { command: 'a1' } } }));
    const source = await resolveSourceLocation({ scope: 'user', name: 'a' });
    const read = await harnessMcpService.readServer(source, 'a');
    const outside = engineWith({ mcpServers: { a: { command: 'a1' }, b: { command: 'outside' } } });
    raceAfterFirstRead(engine(), () => writeKeepingMtime(engine(), outside));
    await expect(
      harnessMcpService.updateServer(source, 'a', { raw: JSON.stringify({ command: 'mine' }), expectedMtime: read.mtime, expectedVersion: read.version }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(await fs.readFile(engine(), 'utf-8')).toBe(outside);
  });

  it('RU-15.1 v2 #3: a caller without a version keeps the mtime comparison', async () => {
    await fs.writeFile(projectMcp(), servers('a1'));
    const source = await resolveSourceLocation({ scope: 'project', name: 'a', projectSlug: 'slug' });
    const read = await harnessMcpService.readServer(source, 'a');
    await writeKeepingMtime(projectMcp(), servers('outside'));
    await expect(
      harnessMcpService.updateServer(source, 'a', { config: { command: 'mine' }, expectedMtime: read.mtime }),
    ).resolves.toMatchObject({ success: true });
  });
});
