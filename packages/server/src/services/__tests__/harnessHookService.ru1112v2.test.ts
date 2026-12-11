/**
 * RU-11.1.2 v2 verify regression (#11) for the hook service: the editor's "Add as a new hook"
 * appends its hook to the file the hook lived in — the raw text as typed, a local file, and a
 * turned-off hook's backup file (so it stays off). Real files under temp dirs, as in
 * harnessHookService.ru1012v2.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessHookService } from '../harnessHookService.js';
import { projectService } from '../projectService.js';

describe('harnessHookService — RU-11.1.2 v2 verify', () => {
  let userRoot: string;
  let projectRoot: string;
  const claudeFile = (name: string) => path.join(projectRoot, '.claude', name);
  const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hook1112-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hook1112-project-'));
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

  it('#11: a raw new hook is appended as typed, every field kept', async () => {
    await fs.writeFile(claudeFile('settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: 'c' }] }] } }));
    const raw = JSON.stringify({ matcher: 'Write', hooks: [{ type: 'command', command: 'b2', async: true }] });
    const res = await harnessHookService.createHook({ scope: 'project', projectSlug: 'slug', event: 'PreToolUse', raw });
    expect(res).toMatchObject({ newGroupIndex: 1, newHookIndex: 0 });
    const after = await readJson(claudeFile('settings.json'));
    expect(after.hooks.PreToolUse).toEqual([
      { matcher: 'Read', hooks: [{ type: 'command', command: 'c' }] },
      { matcher: 'Write', hooks: [{ type: 'command', command: 'b2', async: true }] },
    ]);
  });

  it('#11: a local hook is added to .claude/settings.local.json', async () => {
    const raw = JSON.stringify({ hooks: [{ type: 'command', command: 'b2' }] });
    await harnessHookService.createHook({ scope: 'local', projectSlug: 'slug', event: 'Stop', raw });
    expect((await readJson(claudeFile('settings.local.json'))).hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'b2' }] }]);
    await expect(fs.access(claudeFile('settings.json'))).rejects.toThrow();
  });

  it('#11: a turned-off hook is added to the backup file and stays off', async () => {
    await fs.writeFile(claudeFile('settings.json'), JSON.stringify({ hooks: {} }));
    const raw = JSON.stringify({ hooks: [{ type: 'command', command: 'b2' }] });
    await harnessHookService.createHook({ scope: 'project', projectSlug: 'slug', event: 'Stop', raw, disabledByBackup: true });
    expect((await readJson(claudeFile('hooks.disabled.json'))).hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'b2' }] }]);
    expect((await readJson(claudeFile('settings.json'))).hooks).toEqual({});
    const card = (await harnessHookService.listCards('slug')).cardsByEvent.Stop[0];
    expect(card).toMatchObject({ disabledByBackup: true, enabled: false, config: { command: 'b2' } });
  });
});
