/**
 * RU-11.3 v2 #5 regression for the hook service: the workbench's "Move to local" of a shared
 * project hook is a move — the saved hook lands in this PC's local file and the original
 * leaves the shared one (a turned-off hook moves between the backups and stays off), and a
 * failed removal takes the local addition back out. Real files under temp dirs, as in
 * harnessHookService.ru1112v2.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessHookService } from '../harnessHookService.js';
import { harnessService } from '../harnessService.js';
import { projectService } from '../projectService.js';
import { harnessShareScopeService } from '../harnessShareScopeService.js';

describe('harnessHookService — RU-11.3 v2 #5 (move to local)', () => {
  let userRoot: string;
  let projectRoot: string;
  const claudeFile = (name: string) => path.join(projectRoot, '.claude', name);
  const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hook113-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hook113-project-'));
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(userRoot, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  const source = (over: { groupIndex?: number; hookIndex?: number; disabledByBackup?: boolean } = {}) => ({
    scope: 'project' as const,
    projectSlug: 'slug',
    absoluteFile: claudeFile(over.disabledByBackup ? 'hooks.disabled.json' : 'settings.json'),
    event: 'Stop' as const,
    groupIndex: over.groupIndex ?? 0,
    hookIndex: over.hookIndex ?? 0,
    disabledByBackup: over.disabledByBackup ?? false,
  });

  it('a turned-off hook moves from the project backup to this PC\'s local backup and stays off', async () => {
    await fs.writeFile(claudeFile('settings.json'), JSON.stringify({ hooks: {} }));
    await fs.writeFile(claudeFile('hooks.disabled.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'a', async: true }] }] } }));
    const card = (await harnessHookService.listCards('slug')).cardsByEvent.Stop[0];
    expect(card).toMatchObject({ scope: 'project', disabledByBackup: true });

    await harnessHookService.moveToLocal({
      source: source({ disabledByBackup: true }),
      expectedMtime: card.mtime,
      expectedVersion: card.version,
      config: { type: 'command', command: 'b' },
    });

    expect((await readJson(claudeFile('hooks.disabled.json'))).hooks).toEqual({}); // no empty event left (RU-10.1.2 v2 #26)
    await expect(fs.access(claudeFile('settings.local.json'))).rejects.toThrow();
    const cards = (await harnessHookService.listCards('slug')).cardsByEvent.Stop;
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ scope: 'local', disabledByBackup: true, enabled: false, config: { command: 'b' } });
  });

  it('a failed removal from the shared file takes the local addition back out', async () => {
    await fs.writeFile(claudeFile('settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'a' }] }] } }));
    const card = (await harnessHookService.listCards('slug')).cardsByEvent.Stop[0];
    const realWrite = harnessService.write.bind(harnessService);
    vi.spyOn(harnessService, 'write').mockImplementation(async (ref, body, opts) => {
      if (ref.relativePath === 'settings.json') {
        throw Object.assign(new Error('disk full'), { code: 'EIO' });
      }
      return realWrite(ref, body, opts);
    });

    await expect(
      harnessHookService.moveToLocal({ source: source(), expectedMtime: card.mtime, expectedVersion: card.version, config: { type: 'command', command: 'b' } }),
    ).rejects.toThrow('disk full');

    expect((await readJson(claudeFile('settings.local.json'))).hooks).toEqual({}); // the rollback leaves no empty event (#26)
    expect((await readJson(claudeFile('settings.json'))).hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'a' }] }]);
  });

  it('refuses a move without the generation of the original\'s file — the removal is by position', async () => {
    await fs.writeFile(claudeFile('settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'a' }] }] } }));
    await expect(
      harnessHookService.moveToLocal({ source: source(), expectedMtime: '', config: { type: 'command', command: 'b' } }),
    ).rejects.toMatchObject({ code: 'HARNESS_PARSE_ERROR' });
    await expect(fs.access(claudeFile('settings.local.json'))).rejects.toThrow();
  });
});

/**
 * RU-11.3 v2 N3-1: the shared-file secret gate scans the whole file, so a write that only
 * takes a hook out of a git-tracked file was blocked by a secret already elsewhere in it —
 * the move was rolled back every time. A removal cannot land a secret; adding one still blocks.
 */
describe('harnessHookService — RU-11.3 v2 N3-1 (removal past an existing secret)', () => {
  let userRoot: string;
  let projectRoot: string;
  const claudeFile = (name: string) => path.join(projectRoot, '.claude', name);
  const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));
  const TOKEN = 'sk-abcdefghijklmnopqrstuvwxyz0123';
  const hookA = { type: 'command', command: 'echo a' };
  const hookB = { type: 'command', command: `curl -H x ${TOKEN}` };

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hook113n-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hook113n-project-'));
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
    // The project's own files are tracked by git; the local sibling is ignored.
    vi.spyOn(harnessShareScopeService, 'evaluate').mockImplementation(async (req) => ({
      mode: 'A',
      cards: Object.fromEntries(
        req.relativePaths.map((p) => [p, p.includes('.local.') ? 'local' : 'shared'] as const),
      ),
    }));
    await fs.writeFile(claudeFile('settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [hookA] }, { hooks: [hookB] }] } }));
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(userRoot, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  const loc = () => ({
    scope: 'project' as const,
    projectSlug: 'slug',
    absoluteFile: claudeFile('settings.json'),
    event: 'Stop' as const,
    groupIndex: 0,
    hookIndex: 0,
    disabledByBackup: false,
  });
  const cardA = async () => (await harnessHookService.listCards('slug')).cardsByEvent.Stop[0];

  it('moves a hook to local though another hook of the shared file holds a secret', async () => {
    const card = await cardA();
    await harnessHookService.moveToLocal({
      source: loc(),
      expectedMtime: card.mtime,
      expectedVersion: card.version,
      config: { type: 'command', command: 'echo a2' },
    });

    expect((await readJson(claudeFile('settings.json'))).hooks.Stop).toEqual([{ hooks: [hookB] }]);
    expect((await readJson(claudeFile('settings.local.json'))).hooks.Stop).toEqual([
      { hooks: [{ type: 'command', command: 'echo a2' }] },
    ]);
  });

  it('deletes and turns off a hook of a shared file that holds another secret', async () => {
    let card = await cardA();
    await harnessHookService.updateHook(loc(), { enabled: false, expectedMtime: card.mtime, expectedVersion: card.version });
    expect((await readJson(claudeFile('settings.json'))).hooks.Stop).toEqual([{ hooks: [hookB] }]);
    expect((await readJson(claudeFile('hooks.disabled.json'))).hooks.Stop).toEqual([{ hooks: [hookA] }]);

    card = (await harnessHookService.listCards('slug')).cardsByEvent.Stop.find((c) => !c.disabledByBackup)!;
    await harnessHookService.deleteHook({
      scope: 'project',
      projectSlug: 'slug',
      event: 'Stop',
      groupIndex: card.groupIndex,
      hookIndex: card.hookIndex,
      expectedMtime: card.mtime,
      expectedVersion: card.version,
    });
    expect((await readJson(claudeFile('settings.json'))).hooks).toEqual({}); // no empty event left (#26)
  });

  it('still blocks a write that adds a secret to the shared file', async () => {
    await fs.writeFile(claudeFile('settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [hookA] }] } }));
    const card = await cardA();
    await expect(
      harnessHookService.updateHook(loc(), {
        config: { type: 'command', command: `echo ${TOKEN}` },
        expectedMtime: card.mtime,
        expectedVersion: card.version,
      }),
    ).rejects.toMatchObject({ code: 'HARNESS_SECRET_ON_SHARED', relativePath: '.claude/settings.json' });
  });
});
