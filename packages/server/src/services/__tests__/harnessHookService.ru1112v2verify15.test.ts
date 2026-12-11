/**
 * RU-11.1.2 v2 #37 (verify15 신규-A) — the hook list tells each card how many entries its
 * matcher group holds, every kind counted: an `http` or `agent` hook gets no card but shares
 * the group's matcher, so a matcher save reaches it too. Settings files, the backup file and
 * plugin hook files alike. Real files under temp dirs, as in harnessHookService.ru1012v2.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessHookService } from '../harnessHookService.js';
import { projectService } from '../projectService.js';

const http = { type: 'http', url: 'https://example.test/hook' };
const cmd = (command: string) => ({ type: 'command', command });

describe('harnessHookService — RU-11.1.2 v2 #37 (verify15): group size on hook cards', () => {
  let userRoot: string;
  let projectRoot: string;
  let pluginRoot: string;
  const claudeFile = (name: string) => path.join(projectRoot, '.claude', name);

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hook1112v15-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hook1112v15-project-'));
    pluginRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hook1112v15-plugin-'));
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(userRoot, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
    await fs.rm(pluginRoot, { recursive: true, force: true });
  });

  it('two command hooks and an `http` hook — both cards carry a group of 3', async () => {
    await fs.writeFile(claudeFile('settings.json'), JSON.stringify({
      hooks: { PreToolUse: [{ matcher: 'Write', hooks: [cmd('a'), http, cmd('b')] }] },
    }));
    const cards = (await harnessHookService.listCards('slug')).cardsByEvent.PreToolUse;
    expect(cards.map((c) => [c.hookIndex, c.groupHookCount])).toEqual([[0, 3], [2, 3]]);
  });

  it('one command hook beside an `http` hook — its card carries a group of 2, and the split it allows goes through', async () => {
    await fs.writeFile(claudeFile('settings.json'), JSON.stringify({
      hooks: { PreToolUse: [{ matcher: 'Write', hooks: [http, cmd('a')] }] },
    }));
    const [card] = (await harnessHookService.listCards('slug')).cardsByEvent.PreToolUse;
    expect(card).toMatchObject({ hookIndex: 1, groupHookCount: 2 });
    const res = await harnessHookService.updateHook(card, {
      matcher: 'Read', splitFromGroup: true, expectedMtime: card.mtime, expectedVersion: card.version,
    });
    expect(res).toMatchObject({ newGroupIndex: 1, newHookIndex: 0 });
    const after = JSON.parse(await fs.readFile(claudeFile('settings.json'), 'utf-8'));
    expect(after.hooks.PreToolUse).toEqual([
      { matcher: 'Write', hooks: [http] },
      { matcher: 'Read', hooks: [cmd('a')] },
    ]);
  });

  it('a turned-off hook counts its group in the backup file', async () => {
    await fs.writeFile(claudeFile('settings.json'), JSON.stringify({ hooks: {} }));
    await fs.writeFile(claudeFile('hooks.disabled.json'), JSON.stringify({
      hooks: { Stop: [{ hooks: [cmd('off'), http] }] },
    }));
    const [card] = (await harnessHookService.listCards('slug')).cardsByEvent.Stop;
    expect(card).toMatchObject({ disabledByBackup: true, groupHookCount: 2 });
  });

  it('a plugin hook counts its group in the plugin hook file', async () => {
    await fs.mkdir(path.join(pluginRoot, 'hooks'), { recursive: true });
    await fs.writeFile(path.join(pluginRoot, 'hooks', 'hooks.json'), JSON.stringify({
      hooks: { Stop: [{ hooks: [cmd('p'), { type: 'agent', prompt: 'x' }, http] }] },
    }));
    await fs.mkdir(path.join(userRoot, 'plugins'), { recursive: true });
    await fs.writeFile(path.join(userRoot, 'plugins', 'installed_plugins.json'), JSON.stringify({
      version: 2, plugins: { 'p@m': [{ scope: 'user', installPath: pluginRoot }] },
    }));
    await fs.writeFile(path.join(userRoot, 'settings.json'), JSON.stringify({ enabledPlugins: { 'p@m': true } }));
    const [card] = (await harnessHookService.listCards('slug')).cardsByEvent.Stop;
    expect(card).toMatchObject({ scope: 'plugin', groupHookCount: 3 });
  });
});
