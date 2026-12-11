/**
 * RU-10.1.2 v2 verify27 regression for the hook service (Story 65.7 G-3 round 5):
 * - #34: a settings file a hook write creates — missing, empty or whitespace-only — comes out in
 *   the same layout as every other settings write's first file (`JSON.stringify(value, null, 2)`
 *   plus a newline), not with `{ "hooks": {` on its first line and `} }` on its last. Covers the
 *   project `settings.json`, the `hooks.disabled.json` the first turn-off creates and the
 *   `settings.local.json` a move to local creates.
 * Real files under temp dirs; the project via a mocked `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessHookService } from '../harnessHookService.js';
import { projectService } from '../projectService.js';
import { harnessShareScopeService } from '../harnessShareScopeService.js';

describe('harnessHookService — RU-10.1.2 v2 verify27', () => {
  let userRoot: string;
  let projectRoot: string;
  const claudeFile = (name: string) => path.join(projectRoot, '.claude', name);
  const pretty = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const stopHook = { type: 'command', command: 'echo stop' };

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hookv27-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hookv27-project-'));
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
    vi.spyOn(harnessShareScopeService, 'evaluate').mockImplementation(async (req) => ({
      mode: 'A',
      cards: Object.fromEntries(
        req.relativePaths.map((p) => [p, p.includes('.local.') ? 'local' : 'shared'] as const),
      ),
    }));
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(userRoot, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  describe('#34 a file a hook write creates has the standard layout', () => {
    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['whitespace-only', '  \n'],
    ])('the first hook in a %s settings.json', async (_label, initial) => {
      if (initial !== undefined) await fs.writeFile(claudeFile('settings.json'), initial);
      await harnessHookService.createHook({ scope: 'project', projectSlug: 'slug', event: 'Stop', config: stopHook });
      expect(await fs.readFile(claudeFile('settings.json'), 'utf-8')).toBe(pretty({ hooks: { Stop: [{ hooks: [stopHook] }] } }));
    });

    it('the hooks.disabled.json the first turn-off creates', async () => {
      await fs.writeFile(claudeFile('settings.json'), pretty({ hooks: { Stop: [{ hooks: [stopHook] }] } }));
      const card = (await harnessHookService.listCards('slug')).cardsByEvent.Stop[0];
      await harnessHookService.updateHook(card, { enabled: false, expectedMtime: card.mtime, expectedVersion: card.version });
      expect(await fs.readFile(claudeFile('hooks.disabled.json'), 'utf-8')).toBe(pretty({ hooks: { Stop: [{ hooks: [stopHook] }] } }));
    });

    it('the settings.local.json a move to local creates', async () => {
      await fs.writeFile(claudeFile('settings.json'), pretty({ hooks: { Stop: [{ hooks: [stopHook] }] } }));
      const card = (await harnessHookService.listCards('slug')).cardsByEvent.Stop[0];
      await harnessHookService.moveToLocal({
        source: card, expectedMtime: card.mtime, expectedVersion: card.version, config: stopHook,
      });
      expect(await fs.readFile(claudeFile('settings.local.json'), 'utf-8')).toBe(pretty({ hooks: { Stop: [{ hooks: [stopHook] }] } }));
    });

    it('a hook added to an existing file keeps that file\'s own layout', async () => {
      const original = '{\n    "model": "opus"\n}\n';
      await fs.writeFile(claudeFile('settings.json'), original);
      await harnessHookService.createHook({ scope: 'project', projectSlug: 'slug', event: 'Stop', config: stopHook });
      const text = await fs.readFile(claudeFile('settings.json'), 'utf-8');
      expect(text.startsWith('{\n    "model": "opus"')).toBe(true);
      expect(JSON.parse(text)).toEqual({ model: 'opus', hooks: { Stop: [{ hooks: [stopHook] }] } });
    });
  });
});
