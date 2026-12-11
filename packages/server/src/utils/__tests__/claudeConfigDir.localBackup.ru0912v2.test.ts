/**
 * RU-09.1.2 v2 verify34 new-A — the turned-off local hooks and MCP servers stay in
 * `<home>/.claude/local-disabled` when CLAUDE_CONFIG_DIR moves Claude's config folder. That
 * folder is Hammoc's own keep-place (the engine never reads it): the bundled agent-repo-move
 * renames its slug folders on a move and 1.x kept them there, so following the config folder
 * lost them from the panels after a move or an upgrade.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import {
  getLocalBackupRoot,
  getUserHarnessRoot,
  localBackupDir,
  localBackupFilePath,
  localBackupRelativePath,
  resolveHarnessPath,
} from '../harnessPaths.js';
import { SLUG_RECORD_OWNER_FILE, gatherForgottenMoveRecords } from '../slugRecordAside.js';
import { encodeClaudeProjectSlug } from '../claudeProjectSlug.js';
import { projectService } from '../../services/projectService.js';
import { harnessHookService } from '../../services/harnessHookService.js';
import { harnessMcpService, resolveSourceLocation as resolveMcpSource } from '../../services/harnessMcpService.js';
import { engineProjectKey } from '../harnessPaths.js';
import type { UnfinishedMove } from '../../services/agentRepoMoveBundle.js';

const ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'HAMMOC_HARNESS_HOME_OVERRIDE', 'HAMMOC_ENGINE_CONFIG_OVERRIDE', 'HAMMOC_HOME_OVERRIDE'] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

let tmpRoot: string;
let homeDir: string;
let configDir: string;
let projectRoot: string;
const backups = () => path.join(homeDir, '.claude', 'local-disabled');
const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));
const exists = (file: string) => fs.access(file).then(() => true, () => false);

beforeEach(async () => {
  // The long spelling: an owner record names the real path, not the temp folder's short name.
  tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-local-backup-')));
  homeDir = path.join(tmpRoot, 'home');
  configDir = path.join(tmpRoot, 'claude-alt');
  projectRoot = path.join(tmpRoot, 'project');
  mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(path.join(projectRoot, '.claude'), { recursive: true });
  vi.spyOn(os, 'homedir').mockReturnValue(homeDir);
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.HAMMOC_HOME_OVERRIDE = tmpRoot;
  process.env.CLAUDE_CONFIG_DIR = configDir;
});

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('local-only backups stay at <home>/.claude/local-disabled (RU-09.1.2 v2 verify34 new-A)', () => {
  it('the backup root and a project’s folder are under the home, while the user harness follows CLAUDE_CONFIG_DIR', () => {
    expect(getUserHarnessRoot()).toBe(configDir);
    expect(getLocalBackupRoot()).toBe(backups());
    expect(localBackupDir('D--work-p')).toBe(path.join(backups(), 'D--work-p'));
    expect(localBackupFilePath('D--work-p', 'mcp.disabled.json')).toBe(path.join(backups(), 'D--work-p', 'mcp.disabled.json'));
  });

  it('without CLAUDE_CONFIG_DIR the backups are where they always were — inside the user harness root', () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    expect(getLocalBackupRoot()).toBe(path.join(getUserHarnessRoot(), 'local-disabled'));
  });

  it('a user-scope ref to a backup resolves under the home; any other user path under the config folder', async () => {
    const backup = await resolveHarnessPath({ scope: 'user', relativePath: localBackupRelativePath('slug', 'hooks.disabled.json') });
    expect(backup.absolutePath).toBe(path.join(backups(), 'slug', 'hooks.disabled.json'));
    expect((await resolveHarnessPath({ scope: 'user', relativePath: 'settings.json' })).absolutePath).toBe(path.join(configDir, 'settings.json'));
    // A path that leaves the backups is a config-folder path, and one that leaves both is refused.
    expect((await resolveHarnessPath({ scope: 'user', relativePath: 'local-disabled/../settings.json' })).absolutePath).toBe(path.join(configDir, 'settings.json'));
    await expect(resolveHarnessPath({ scope: 'user', relativePath: 'local-disabled/../../x' })).rejects.toMatchObject({ code: 'HARNESS_PATH_DENIED' });
  });

  it('turning a local hook off keeps it in <home>/.claude/local-disabled, and the panel lists it from there', async () => {
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
    await fs.writeFile(path.join(projectRoot, '.gitignore'), '**/.claude/**/*.local.*\n');
    const localHook = { type: 'command', command: 'echo local' };
    await fs.writeFile(path.join(projectRoot, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [localHook] }] } }));

    let list = await harnessHookService.listCards('slug');
    const on = list.cardsByEvent.Stop[0];
    await harnessHookService.updateHook(on, { enabled: false, expectedMtime: on.mtime, expectedBackupMtime: list.backupMtimeByScope.local });

    const kept = path.join(backups(), 'slug', 'hooks.disabled.json');
    expect((await readJson(kept)).hooks.Stop).toEqual([{ hooks: [localHook] }]);
    expect(await exists(path.join(configDir, 'local-disabled'))).toBe(false);
    list = await harnessHookService.listCards('slug');
    expect(list.cardsByEvent.Stop[0]).toMatchObject({ scope: 'local', disabledByBackup: true, absoluteFile: kept });
  });

  it('a local MCP server turned off is kept in <home>/.claude/local-disabled and listed from there', async () => {
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
    const engine = path.join(configDir, '.claude.json');
    await fs.writeFile(engine, JSON.stringify({ projects: { [engineProjectKey(projectRoot)]: { mcpServers: { s: { command: 'a' } } } } }, null, 2));

    const source = await resolveMcpSource({ scope: 'local', name: 's', projectSlug: 'slug' });
    await harnessMcpService.updateServer(source, 's', { enabled: false });

    const kept = path.join(backups(), 'slug', 'mcp.disabled.json');
    expect((await readJson(kept)).mcpServers.s).toEqual({ command: 'a' });
    expect(await exists(path.join(configDir, 'local-disabled'))).toBe(false);
    const card = (await harnessMcpService.listCards('slug')).cards.find((c) => c.name === 's')!;
    expect(card).toMatchObject({ activeScope: 'local', enabled: false });
    expect(path.resolve(card.sources[0].absoluteFile)).toBe(path.resolve(kept));
  });

  it('a forgotten move’s rename of a backup folder at <home>/.claude/local-disabled is gathered, as the tool made it', async () => {
    const from = path.join(tmpRoot, 'work', 'p');
    const to = path.join(tmpRoot, 'work', 'q');
    const fromSlug = encodeClaudeProjectSlug(from);
    const toSlug = encodeClaudeProjectSlug(to);
    // The tool renamed `<home>/.claude/local-disabled/<from>` to `<to>`; the project is back at `from`.
    const moved = path.join(backups(), toSlug);
    mkdirSync(moved, { recursive: true });
    await fs.writeFile(path.join(moved, 'hooks.disabled.json'), '{"hooks":{}}');
    const m: UnfinishedMove = {
      id: 'm1',
      from,
      to,
      slugPairs: [{ from: fromSlug, to: toSlug }],
      steps: [{ type: 'rename', from: path.join(backups(), fromSlug), to: moved, state: 'done', undone: false, sourceKept: false }],
      backupForgotten: true,
    };

    expect(await gatherForgottenMoveRecords(m, 'from')).toBeNull();
    expect(await exists(path.join(backups(), fromSlug, 'hooks.disabled.json'))).toBe(true);
    expect(await exists(moved)).toBe(false);
    expect((await readJson(path.join(backups(), fromSlug, SLUG_RECORD_OWNER_FILE))).path).toBe(from);
  });
});
